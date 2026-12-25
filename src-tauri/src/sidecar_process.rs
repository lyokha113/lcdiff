use std::{
    collections::{HashMap, VecDeque, hash_map::DefaultHasher},
    env,
    ffi::OsString,
    fs,
    hash::{Hash, Hasher},
    io::{BufReader, BufWriter},
    path::PathBuf,
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    sync::{Arc, Mutex, mpsc},
    thread,
    time::{Duration, UNIX_EPOCH},
};

use lcdiff_core::{
    DecompileEngine, DecompileOptions, SidecarAction, SidecarRequest, SidecarResponse, read_frame,
    write_frame,
};
use tempfile::TempDir;

pub struct SidecarClient {
    child: Option<SidecarProcess>,
    shutdown: SidecarShutdown,
    next_id: u64,
    cache: std::sync::Arc<std::sync::Mutex<ResponseCache>>,
    resource_dir: Option<PathBuf>,
    request_timeout: Duration,
}

struct SidecarProcess {
    stdin: BufWriter<ChildStdin>,
    stdout: Option<BufReader<ChildStdout>>,
}

#[derive(Clone, Default)]
pub(crate) struct SidecarShutdown {
    lifecycle: Arc<Mutex<SidecarLifecycle>>,
}

#[derive(Default)]
struct SidecarLifecycle {
    // The folder is the child's temp folder: a killed child cannot clean up.
    child: Option<(Child, TempDir)>,
    closed: bool,
}

impl SidecarShutdown {
    pub(crate) fn shutdown(&self) {
        let child = {
            let mut lifecycle = self
                .lifecycle
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            lifecycle.closed = true;
            lifecycle.child.take()
        };
        end(child);
    }

    fn stop(&self) {
        let child = self
            .lifecycle
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .child
            .take();
        end(child);
    }

    fn register(&self, child: Child, temp_dir: TempDir) -> Result<(), String> {
        let mut lifecycle = self
            .lifecycle
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !lifecycle.closed {
            lifecycle.child = Some((child, temp_dir));
            return Ok(());
        }
        drop(lifecycle);
        end(Some((child, temp_dir)));
        Err("sidecar is shutting down".to_owned())
    }
}

fn end(child: Option<(Child, TempDir)>) {
    if let Some((mut child, _temp_dir)) = child {
        child.kill().ok();
        child.wait().ok();
    }
}

#[derive(Default)]
struct ResponseCache {
    values: HashMap<String, String>,
    order: VecDeque<String>,
    bytes: usize,
}

const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const CACHE_LIMIT_BYTES: usize = 128 * 1024 * 1024;

#[cfg(any(windows, test))]
fn windows_sidecar_creation_flags() -> u32 {
    0x0800_0000
}

#[cfg(windows)]
fn configure_sidecar_process(command: &mut Command) {
    use std::os::windows::process::CommandExt;

    command.creation_flags(windows_sidecar_creation_flags());
}

#[cfg(not(windows))]
fn configure_sidecar_process(_command: &mut Command) {}

impl Default for SidecarClient {
    fn default() -> Self {
        Self::new(None)
    }
}

impl SidecarClient {
    pub fn new(resource_dir: Option<PathBuf>) -> Self {
        Self {
            child: None,
            shutdown: SidecarShutdown::default(),
            next_id: 1,
            cache: std::sync::Arc::new(std::sync::Mutex::new(ResponseCache::default())),
            resource_dir,
            request_timeout: REQUEST_TIMEOUT,
        }
    }

    pub fn prefetch_worker(&self) -> Self {
        Self {
            child: None,
            shutdown: SidecarShutdown::default(),
            next_id: 1,
            cache: std::sync::Arc::clone(&self.cache),
            resource_dir: self.resource_dir.clone(),
            request_timeout: self.request_timeout,
        }
    }

    pub fn decompile(
        &mut self,
        engine: DecompileEngine,
        archive_path: String,
        entry_path: String,
    ) -> Result<String, String> {
        self.request(
            SidecarAction::Decompile,
            Some(engine),
            DecompileOptions::default(),
            archive_path,
            entry_path,
        )
    }

    pub fn warm_start(&mut self) -> Result<(), String> {
        if self.child.is_none() {
            self.start()?;
        }
        let id = self.next_request_id();
        let response = self.send(&SidecarRequest {
            id,
            action: SidecarAction::Ping,
            engine: None,
            classpath: Vec::new(),
            entry: None,
            target: None,
            options: DecompileOptions::default(),
        })?;
        if response.ok {
            Ok(())
        } else {
            Err(sidecar_error(response))
        }
    }

    pub fn disassemble(
        &mut self,
        archive_path: String,
        entry_path: String,
    ) -> Result<String, String> {
        self.request(
            SidecarAction::Disassemble,
            None,
            DecompileOptions::default(),
            archive_path,
            entry_path,
        )
    }

    /// Bytecode without line numbers and other debug data.
    pub fn disassemble_code(
        &mut self,
        archive_path: String,
        entry_path: String,
    ) -> Result<String, String> {
        let options = DecompileOptions {
            show_line_numbers: Some(false),
            ..DecompileOptions::default()
        };
        self.request(
            SidecarAction::Disassemble,
            None,
            options,
            archive_path,
            entry_path,
        )
    }

    /// Hash of the class code without debug data; equal for two builds of one source.
    pub fn code_hash(
        &mut self,
        archive_path: String,
        entry_path: String,
    ) -> Result<String, String> {
        self.request(
            SidecarAction::CodeHash,
            None,
            DecompileOptions::default(),
            archive_path,
            entry_path,
        )
    }

    pub fn cancel_current_request(&mut self) {
        self.stop();
    }

    pub(crate) fn shutdown(&mut self) {
        self.child = None;
        self.shutdown.shutdown();
    }

    pub(crate) fn shutdown_handle(&self) -> SidecarShutdown {
        self.shutdown.clone()
    }

    fn request(
        &mut self,
        action: SidecarAction,
        engine: Option<DecompileEngine>,
        options: DecompileOptions,
        archive_path: String,
        entry_path: String,
    ) -> Result<String, String> {
        let cache_key = cache_key(action, engine, &options, &archive_path, &entry_path)?;
        if let Some(source) = self
            .cache
            .lock()
            .map_err(|_| "sidecar cache lock is poisoned".to_owned())?
            .get(&cache_key)
        {
            return Ok(source);
        }
        let request = SidecarRequest {
            id: self.next_request_id(),
            action,
            engine,
            classpath: vec![archive_path],
            entry: Some(entry_path),
            target: None,
            options,
        };
        for attempt in 0..=1 {
            match self.send(&request) {
                Ok(response) if response.ok => {
                    let source = response
                        .source
                        .ok_or_else(|| "sidecar returned no source".to_owned())?;
                    self.cache
                        .lock()
                        .map_err(|_| "sidecar cache lock is poisoned".to_owned())?
                        .put(cache_key, source.clone());
                    return Ok(source);
                }
                Ok(response) => return Err(sidecar_error(response)),
                Err(error) if attempt == 0 => {
                    self.stop();
                    if self.start().is_err() {
                        return Err(error);
                    }
                }
                Err(error) => return Err(error),
            }
        }
        unreachable!("retry loop always returns")
    }

    fn send(&mut self, request: &SidecarRequest) -> Result<SidecarResponse, String> {
        if self.child.is_none() {
            self.start()?;
        }
        let child = self.child.as_mut().expect("child was started");
        write_frame(&mut child.stdin, request).map_err(|error| error.to_string())?;
        use std::io::Write;
        child.stdin.flush().map_err(|error| error.to_string())?;
        let mut stdout = child
            .stdout
            .take()
            .ok_or("sidecar stdout reader is unavailable")?;
        let (sender, receiver) = mpsc::sync_channel(1);
        thread::spawn(move || {
            let response = read_frame(&mut stdout).map_err(|error| error.to_string());
            sender.send((response, stdout)).ok();
        });
        match receiver.recv_timeout(self.request_timeout) {
            Ok((response, stdout)) => {
                child.stdout = Some(stdout);
                response
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                self.stop();
                Err(format!(
                    "decompiler sidecar timed out after {} seconds",
                    self.request_timeout.as_secs_f32()
                ))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                self.stop();
                Err("decompiler sidecar response worker disconnected".to_owned())
            }
        }
    }

    fn start(&mut self) -> Result<(), String> {
        let jar = sidecar_jar(self.resource_dir.as_deref());
        if !jar.is_file() {
            return Err(format!(
                "decompiler sidecar is unavailable: build {}",
                jar.display()
            ));
        }
        let temp_dir = tempfile::Builder::new()
            .prefix("lcdiff-sidecar-")
            .tempdir()
            .map_err(|error| format!("cannot create a temporary folder: {error}"))?;
        let mut temp_option = OsString::from("-Djava.io.tmpdir=");
        temp_option.push(temp_dir.path());
        let mut process = Command::new(java_executable(self.resource_dir.as_deref()));
        process
            .arg(temp_option)
            .arg("-jar")
            .arg(&jar)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());
        configure_sidecar_process(&mut process);
        let mut process = process
            .spawn()
            .map_err(|error| format!("cannot spawn decompiler sidecar: {error}"))?;
        let stdin = process.stdin.take().ok_or("sidecar stdin is unavailable")?;
        let stdout = process
            .stdout
            .take()
            .ok_or("sidecar stdout is unavailable")?;
        self.shutdown.register(process, temp_dir)?;
        self.child = Some(SidecarProcess {
            stdin: BufWriter::new(stdin),
            stdout: Some(BufReader::new(stdout)),
        });
        Ok(())
    }

    fn stop(&mut self) {
        self.child = None;
        self.shutdown.stop();
    }

    fn next_request_id(&mut self) -> String {
        let id = format!("desktop-{}", self.next_id);
        self.next_id += 1;
        id
    }
}

impl Drop for SidecarClient {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(test)]
pub(crate) fn sidecar_clients_share_cache(left: &SidecarClient, right: &SidecarClient) -> bool {
    std::sync::Arc::ptr_eq(&left.cache, &right.cache)
}

fn sidecar_jar(resource_dir: Option<&std::path::Path>) -> PathBuf {
    env::var_os("LCDIFF_SIDECAR_JAR").map_or_else(
        || {
            resource_candidate(resource_dir, "sidecar/lcdiff-sidecar.jar").unwrap_or_else(|| {
                PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(format!(
                    "../sidecar/target/lcdiff-sidecar-{}.jar",
                    env!("CARGO_PKG_VERSION")
                ))
            })
        },
        PathBuf::from,
    )
}

fn java_executable(resource_dir: Option<&std::path::Path>) -> PathBuf {
    env::var_os("LCDIFF_JAVA").map_or_else(
        || {
            resource_candidate(resource_dir, java_relative_path())
                .unwrap_or_else(|| PathBuf::from("java"))
        },
        PathBuf::from,
    )
}

fn java_relative_path() -> &'static str {
    if cfg!(windows) {
        "jre/bin/java.exe"
    } else {
        "jre/bin/java"
    }
}

fn resource_candidate(resource_dir: Option<&std::path::Path>, relative: &str) -> Option<PathBuf> {
    executable_resource_dirs()
        .into_iter()
        .chain(resource_dir.map(PathBuf::from))
        .flat_map(|root| [root.join(relative), root.join("resources").join(relative)])
        .chain([PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join(relative)])
        .find(|candidate| candidate.is_file())
}

fn executable_resource_dirs() -> Vec<PathBuf> {
    let Ok(executable) = env::current_exe() else {
        return Vec::new();
    };
    let Some(parent) = executable.parent() else {
        return Vec::new();
    };
    let mut candidates = vec![parent.join("resources")];
    if parent.file_name().is_some_and(|name| name == "MacOS")
        && let Some(contents) = parent.parent()
    {
        candidates.push(contents.join("Resources"));
    }
    candidates
}

fn cache_key(
    action: SidecarAction,
    engine: Option<DecompileEngine>,
    options: &DecompileOptions,
    archive_path: &str,
    entry_path: &str,
) -> Result<String, String> {
    let mut metadata = fs::metadata(archive_path).map_err(|error| error.to_string())?;
    if metadata.is_dir() {
        // Editing a file does not change the date of the folder it is in.
        metadata = fs::metadata(std::path::Path::new(archive_path).join(entry_path))
            .map_err(|error| error.to_string())?;
    }
    let canonical_path =
        fs::canonicalize(archive_path).unwrap_or_else(|_| PathBuf::from(archive_path));
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |duration| duration.as_nanos());
    let mut options_hash = DefaultHasher::new();
    options.hash(&mut options_hash);
    Ok(format!(
        "{action:?}|{engine:?}|{}|options={:016x}|{}|{}|{modified}|{entry_path}",
        engine_version(action, engine),
        options_hash.finish(),
        canonical_path.display(),
        metadata.len()
    ))
}

fn engine_version(action: SidecarAction, engine: Option<DecompileEngine>) -> &'static str {
    match (action, engine) {
        (SidecarAction::Decompile, Some(DecompileEngine::Cfr)) => "cfr-0.152",
        (SidecarAction::Decompile, Some(DecompileEngine::JdCore)) => "jd-core-1.3.3",
        (SidecarAction::Decompile, Some(DecompileEngine::JdCoreV0)) => "jd-core-v0-0.8.29",
        (SidecarAction::Decompile, Some(DecompileEngine::Vineflower)) => "vineflower-1.12.0",
        (SidecarAction::Disassemble | SidecarAction::CodeHash, _) => "asm-9.10.1",
        _ => "control-v1",
    }
}

impl ResponseCache {
    fn get(&mut self, key: &str) -> Option<String> {
        let value = self.values.get(key).cloned()?;
        self.order.retain(|candidate| candidate != key);
        self.order.push_back(key.to_owned());
        Some(value)
    }

    fn put(&mut self, key: String, value: String) {
        if let Some(previous) = self.values.remove(&key) {
            self.bytes -= previous.len();
            self.order.retain(|candidate| candidate != &key);
        }
        self.bytes += value.len();
        self.order.push_back(key.clone());
        self.values.insert(key, value);
        while self.bytes > CACHE_LIMIT_BYTES {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if let Some(value) = self.values.remove(&oldest) {
                self.bytes -= value.len();
            }
        }
    }
}

fn sidecar_error(response: SidecarResponse) -> String {
    format!(
        "{}: {}",
        response
            .error_kind
            .unwrap_or_else(|| "EngineError".to_owned()),
        response
            .message
            .unwrap_or_else(|| "decompiler sidecar failed".to_owned())
    )
}

#[cfg(test)]
mod tests {
    use std::fs::File;

    #[cfg(unix)]
    use std::{
        process::{Child, Command, Stdio},
        sync::{Arc, Mutex, mpsc},
        thread,
        time::Duration,
    };

    use lcdiff_core::{DecompileEngine, DecompileOptions, SidecarAction};

    #[cfg(unix)]
    use lcdiff_core::SidecarRequest;
    use tempfile::tempdir;

    use super::{ResponseCache, SidecarClient, cache_key};

    #[cfg(unix)]
    use super::{SidecarProcess, SidecarShutdown};

    #[cfg(unix)]
    fn process_is_running(pid: u32) -> bool {
        Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    }

    #[cfg(unix)]
    fn attach_process(client: &mut SidecarClient, mut process: Child) -> u32 {
        let pid = process.id();
        let stdin = process.stdin.take().unwrap();
        let stdout = process.stdout.take().unwrap();
        client
            .shutdown
            .register(process, tempdir().unwrap())
            .unwrap();
        client.child = Some(SidecarProcess {
            stdin: std::io::BufWriter::new(stdin),
            stdout: Some(std::io::BufReader::new(stdout)),
        });
        pid
    }

    #[test]
    fn caches_source_values() {
        let mut cache = ResponseCache::default();
        cache.put("key".to_owned(), "source".to_owned());
        assert_eq!(cache.get("key").as_deref(), Some("source"));
    }

    #[test]
    fn cache_hits_refresh_lru_order() {
        let mut cache = ResponseCache::default();
        cache.put("first".to_owned(), "one".to_owned());
        cache.put("second".to_owned(), "two".to_owned());

        assert_eq!(cache.get("first").as_deref(), Some("one"));
        assert_eq!(cache.order, ["second", "first"]);
    }

    #[test]
    fn prefetch_worker_shares_cache() {
        let client = SidecarClient::default();
        let worker = client.prefetch_worker();
        client
            .cache
            .lock()
            .unwrap()
            .put("shared".to_owned(), "source".to_owned());
        assert_eq!(
            worker.cache.lock().unwrap().get("shared").as_deref(),
            Some("source")
        );
    }

    #[test]
    fn archive_metadata_changes_cache_key() {
        let dir = tempdir().unwrap();
        let archive = dir.path().join("app.jar");
        File::create(&archive).unwrap();
        let first = cache_key(
            SidecarAction::Decompile,
            Some(DecompileEngine::Cfr),
            &DecompileOptions::default(),
            archive.to_str().unwrap(),
            "pkg/A.class",
        )
        .unwrap();
        std::fs::write(&archive, b"changed").unwrap();
        let second = cache_key(
            SidecarAction::Decompile,
            Some(DecompileEngine::Cfr),
            &DecompileOptions::default(),
            archive.to_str().unwrap(),
            "pkg/A.class",
        )
        .unwrap();
        assert_ne!(first, second);
    }

    #[test]
    fn archive_paths_partition_cache_keys() {
        let dir = tempdir().unwrap();
        let left = dir.path().join("left.jar");
        let right = dir.path().join("right.jar");
        std::fs::write(&left, b"same bytes").unwrap();
        std::fs::write(&right, b"same bytes").unwrap();

        let left_key = cache_key(
            SidecarAction::Decompile,
            Some(DecompileEngine::Cfr),
            &DecompileOptions::default(),
            left.to_str().unwrap(),
            "pkg/A.class",
        )
        .unwrap();
        let right_key = cache_key(
            SidecarAction::Decompile,
            Some(DecompileEngine::Cfr),
            &DecompileOptions::default(),
            right.to_str().unwrap(),
            "pkg/A.class",
        )
        .unwrap();

        assert_ne!(left_key, right_key);
    }

    #[test]
    fn options_partition_cache_keys() {
        let dir = tempdir().unwrap();
        let archive = dir.path().join("app.jar");
        File::create(&archive).unwrap();
        let default_key = cache_key(
            SidecarAction::Decompile,
            Some(DecompileEngine::Cfr),
            &DecompileOptions::default(),
            archive.to_str().unwrap(),
            "pkg/A.class",
        )
        .unwrap();
        let configured_key = cache_key(
            SidecarAction::Decompile,
            Some(DecompileEngine::Cfr),
            &DecompileOptions {
                indent_string: Some("  ".to_owned()),
                ..DecompileOptions::default()
            },
            archive.to_str().unwrap(),
            "pkg/A.class",
        )
        .unwrap();

        assert_ne!(default_key, configured_key);
    }

    #[test]
    fn windows_sidecar_creation_flags_disable_console() {
        assert_eq!(super::windows_sidecar_creation_flags(), 0x0800_0000);
        assert!(
            include_str!("sidecar_process.rs").contains("configure_sidecar_process(&mut process);")
        );
    }

    #[cfg(unix)]
    #[test]
    fn stops_process_after_timeout() {
        let process = Command::new("sh")
            .args(["-c", "sleep 5"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut client = SidecarClient::default();
        client.request_timeout = Duration::from_millis(20);
        attach_process(&mut client, process);
        let error = client
            .send(&SidecarRequest {
                id: "timeout".to_owned(),
                action: SidecarAction::Ping,
                engine: None,
                classpath: Vec::new(),
                entry: None,
                target: None,
                options: DecompileOptions::default(),
            })
            .unwrap_err();
        assert!(error.contains("timed out"));
        assert!(client.child.is_none());
    }

    #[cfg(unix)]
    #[test]
    fn cancel_current_request_stops_running_process() {
        let process = Command::new("sh")
            .args(["-c", "sleep 5"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut client = SidecarClient::default();
        attach_process(&mut client, process);

        client.cancel_current_request();

        assert!(client.child.is_none());
    }

    #[cfg(unix)]
    #[test]
    fn shutdown_stops_running_process() {
        let process = Command::new("sh")
            .args(["-c", "sleep 5"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut client = SidecarClient::default();
        let pid = attach_process(&mut client, process);

        client.shutdown();

        assert!(client.child.is_none());
        assert!(!process_is_running(pid), "process {pid} survived shutdown");
    }

    #[cfg(unix)]
    #[test]
    fn shutdown_before_registration_stops_running_process() {
        let process = Command::new("sh")
            .args(["-c", "sleep 5"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let pid = process.id();
        let shutdown = SidecarShutdown::default();

        shutdown.shutdown();
        assert_eq!(
            shutdown.register(process, tempdir().unwrap()).unwrap_err(),
            "sidecar is shutting down"
        );

        assert!(!process_is_running(pid), "process {pid} survived shutdown");
    }

    #[cfg(unix)]
    #[test]
    fn shutdown_handle_stops_running_process_while_client_lock_is_held() {
        let process = Command::new("sh")
            .args(["-c", "sleep 5"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut client = SidecarClient::default();
        let pid = attach_process(&mut client, process);
        let shutdown = client.shutdown_handle();
        let client = Arc::new(Mutex::new(client));
        let (locked_sender, locked_receiver) = mpsc::sync_channel(1);
        let (release_sender, release_receiver) = mpsc::sync_channel(1);
        let held_client = Arc::clone(&client);
        let holder = thread::spawn(move || {
            let _guard = held_client.lock().unwrap();
            locked_sender.send(()).unwrap();
            release_receiver.recv().unwrap();
        });
        locked_receiver
            .recv_timeout(Duration::from_secs(1))
            .unwrap();

        let (shutdown_sender, shutdown_receiver) = mpsc::sync_channel(1);
        let shutdown_thread = thread::spawn(move || {
            shutdown.shutdown();
            shutdown_sender.send(()).unwrap();
        });
        shutdown_receiver
            .recv_timeout(Duration::from_secs(1))
            .unwrap();
        assert!(!process_is_running(pid), "process {pid} survived shutdown");

        release_sender.send(()).unwrap();
        holder.join().unwrap();
        shutdown_thread.join().unwrap();
    }
}
