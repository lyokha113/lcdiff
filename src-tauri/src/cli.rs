//! The `lcdiff diff` command: a comparison report without the window.

use std::{
    collections::{BTreeMap, HashSet},
    io::Write,
    path::PathBuf,
    sync::Mutex,
    time::Duration,
};

use lcdiff_core::{
    Archive, ArchiveSourceKind, ComparePair, DEFAULT_DECOMPILE_ENGINE, EntryKind, PairStatus,
    compare, is_build_metadata, outer_class, pair_renamed_archives, same_entry,
};
use serde::Serialize;

use crate::{
    code_compare::{MAX_NESTING, open_inner, same_code},
    menu::launch_dir,
    sidecar_process::SidecarClient,
};

const HELP: &str = "\
Usage:
  lcdiff                                  Open LCDiff
  lcdiff <source>                         Open a source in View
  lcdiff <left> <right> [--focus <class>] Open two sources in Compare
  lcdiff diff <left> <right> [--json]     Print what really changed

A source is a JAR, ZIP, WAR, EAR, folder, or text file. Left is the old side.
`diff` hides classes that were only built again, and pairs JARs whose names
differ only by version. It exits with 0 after comparing and 2 on an error.
";

/// Runs a terminal command, or returns `None` when the window should open.
pub(crate) fn run(
    args: &[String],
    version: &str,
    resource_dir: impl FnOnce() -> Option<PathBuf>,
) -> Option<i32> {
    let result = match args.first().map(String::as_str) {
        Some("--help" | "-h") => Ok(HELP.to_owned()),
        Some("--version" | "-V") => Ok(format!("lcdiff {version}\n")),
        Some("diff") => diff_command(&args[1..], resource_dir),
        _ => return None,
    };
    attach_parent_console();
    let result = result.and_then(|output| {
        let mut stdout = std::io::stdout();
        match stdout
            .write_all(output.as_bytes())
            .and_then(|()| stdout.flush())
        {
            // A closed pipe (`| head`) is the reader's choice, not an error.
            Err(error) if error.kind() != std::io::ErrorKind::BrokenPipe => {
                Err(format!("cannot write the report: {error}"))
            }
            _ => Ok(()),
        }
    });
    Some(match result {
        Ok(()) => 0,
        Err(error) => {
            writeln!(std::io::stderr(), "lcdiff: {error}").ok();
            2
        }
    })
}

/// The Windows release binary is a GUI program, so it starts without a console.
/// Redirected output already has a handle and must keep it.
#[cfg(windows)]
fn attach_parent_console() {
    use windows_sys::Win32::System::Console::{
        ATTACH_PARENT_PROCESS, AttachConsole, GetStdHandle, STD_OUTPUT_HANDLE,
    };
    unsafe {
        if GetStdHandle(STD_OUTPUT_HANDLE).is_null() {
            AttachConsole(ATTACH_PARENT_PROCESS);
        }
    }
}

#[cfg(not(windows))]
fn attach_parent_console() {}

fn diff_command(
    args: &[String],
    resource_dir: impl FnOnce() -> Option<PathBuf>,
) -> Result<String, String> {
    let mut json = false;
    let mut sources = Vec::new();
    for arg in args {
        match arg.as_str() {
            "--json" => json = true,
            "--help" | "-h" => return Ok(HELP.to_owned()),
            flag if flag.starts_with('-') => {
                return Err(format!("unknown option {flag}\n\n{HELP}"));
            }
            source => sources.push(source),
        }
    }
    let [left, right] = sources.as_slice() else {
        return Err(format!("diff needs exactly two sources\n\n{HELP}"));
    };
    let left = open_source(left)?;
    let right = open_source(right)?;
    let mut sidecar = SidecarClient::new(resource_dir());
    // Without the sidecar every class would look changed; fail instead.
    sidecar.warm_start()?;
    let report = build_report(&left, &right, &Mutex::new(sidecar))?;
    if json {
        serde_json::to_string(&report)
            .map(|output| output + "\n")
            .map_err(|error| error.to_string())
    } else {
        Ok(report.to_text())
    }
}

fn open_source(path: &str) -> Result<Archive, String> {
    // The shell has already unquoted and expanded the path, so take it as it is.
    let absolute = launch_dir().join(path);
    if !absolute.is_file() && !absolute.is_dir() {
        return Err(format!("{path}: no such file or folder"));
    }
    Archive::open_validated(absolute).map_err(|error| format!("{path}: {error}"))
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Status {
    Changed,
    Rebuilt,
    Added,
    Removed,
    Identical,
}

impl Status {
    fn label(self) -> &'static str {
        match self {
            Self::Changed => "changed",
            Self::Rebuilt => "rebuilt",
            Self::Added => "added",
            Self::Removed => "removed",
            Self::Identical => "identical",
        }
    }
}

#[derive(Debug, Default, Serialize)]
struct Counts {
    changed: usize,
    rebuilt: usize,
    added: usize,
    removed: usize,
    identical: usize,
}

impl Counts {
    fn add(&mut self, status: Status) {
        *match status {
            Status::Changed => &mut self.changed,
            Status::Rebuilt => &mut self.rebuilt,
            Status::Added => &mut self.added,
            Status::Removed => &mut self.removed,
            Status::Identical => &mut self.identical,
        } += 1;
    }

    fn to_text(&self) -> String {
        format!(
            "{} changed, {} rebuilt, {} added, {} removed, {} identical",
            self.changed, self.rebuilt, self.added, self.removed, self.identical
        )
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum View {
    Java,
    Bytecode,
    Text,
    Binary,
}

#[derive(Debug, Serialize)]
struct Change {
    path: String,
    /// Changed class files, when they are not just the class at `path`.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    classes: Vec<String>,
    view: View,
    diff: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ArchiveStatus {
    path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    right_path: Option<String>,
    status: Status,
}

#[derive(Debug, Serialize)]
struct Ambiguous {
    left: Vec<String>,
    right: Vec<String>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    left: String,
    right: String,
    summary: Counts,
    /// Counts of the archives inside the sources; `archives` lists those that
    /// are not identical under the same name.
    #[serde(skip_serializing_if = "Option::is_none")]
    archive_summary: Option<Counts>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    archives: Vec<ArchiveStatus>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    ambiguous_archives: Vec<Ambiguous>,
    changed: Vec<Change>,
    added: Vec<String>,
    removed: Vec<String>,
    /// Manifests, Maven files and signatures that differ.
    build_metadata: Vec<String>,
    /// Symbolic links in a folder source, which are not followed.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    skipped_links: Vec<String>,
}

impl Report {
    fn to_text(&self) -> String {
        let mut text = format!("{}\n", self.summary.to_text());
        if let Some(archives) = &self.archive_summary {
            text += &format!("archives: {}\n", archives.to_text());
        }
        for archive in &self.archives {
            let renamed = archive
                .right_path
                .as_ref()
                .map_or_else(String::new, |right| format!(" -> {right}"));
            text += &format!("{} {}{renamed}\n", archive.status.label(), archive.path);
        }
        for names in &self.ambiguous_archives {
            text += &format!(
                "not paired: {} | {}\n",
                names.left.join(", "),
                names.right.join(", ")
            );
        }
        for path in &self.removed {
            text += &format!("removed {path}\n");
        }
        for path in &self.added {
            text += &format!("added {path}\n");
        }
        for path in &self.build_metadata {
            text += &format!("build metadata {path}\n");
        }
        for path in &self.skipped_links {
            text += &format!("not compared (symbolic link) {path}\n");
        }
        for change in &self.changed {
            text += &format!("\nchanged {}\n", change.path);
            if !change.classes.is_empty() {
                text += &format!("classes: {}\n", change.classes.join(", "));
            }
            if let Some(error) = &change.error {
                text += &format!("({error})\n");
            }
            match &change.diff {
                Some(diff) => text += diff,
                None => text += "(no text diff)\n",
            }
        }
        text
    }

    fn add_archive(&mut self, path: String, right_path: Option<String>, status: Status) {
        self.archive_summary
            .get_or_insert_with(Counts::default)
            .add(status);
        if status != Status::Identical || right_path.is_some() {
            self.archives.push(ArchiveStatus {
                path,
                right_path,
                status,
            });
        }
    }
}

fn build_report(
    left: &Archive,
    right: &Archive,
    sidecar: &Mutex<SidecarClient>,
) -> Result<Report, String> {
    let mut skipped_links = [left, right]
        .iter()
        .flat_map(|archive| archive.skipped_links().to_vec())
        .collect::<Vec<_>>();
    skipped_links.sort();
    skipped_links.dedup();
    let mut report = Report {
        left: left.path().display().to_string(),
        right: right.path().display().to_string(),
        skipped_links,
        ..Report::default()
    };
    // Two files are one pair, whatever they are called.
    let renamed = [left, right]
        .iter()
        .all(|archive| archive.metadata().source_kind == ArchiveSourceKind::File)
        .then(|| left.entries().next())
        .flatten()
        .map(|entry| right.clone().listed_as(&entry.path));
    let right = renamed.as_ref().unwrap_or(right);
    let sides = Sides {
        left,
        right,
        left_prefix: String::new(),
        right_prefix: String::new(),
    };
    sides.collect(&mut report, sidecar)?;
    Ok(report)
}

/// Two archives being compared, with the `lib/a.jar!/` prefix of each.
struct Sides<'a> {
    left: &'a Archive,
    right: &'a Archive,
    left_prefix: String,
    right_prefix: String,
}

impl Sides<'_> {
    /// Adds everything below these archives and reports whether code changed.
    fn collect(&self, report: &mut Report, sidecar: &Mutex<SidecarClient>) -> Result<bool, String> {
        let mut archives = Vec::new();
        let mut groups = BTreeMap::<String, Vec<ComparePair>>::new();
        for pair in compare(self.left, self.right).pairs {
            match pair.kind() {
                EntryKind::Directory => {}
                EntryKind::Archive => archives.push(pair),
                _ => {
                    // An inner class counts with its outer class.
                    let owner = outer_class(&pair.path, |path| {
                        self.left.entry(path).is_some() || self.right.entry(path).is_some()
                    });
                    groups.entry(owner).or_default().push(pair);
                }
            }
        }
        let mut changed = false;
        for (owner, members) in groups {
            changed |= self.collect_group(report, sidecar, owner, members);
        }
        changed |= self.collect_archives(report, sidecar, &archives)?;
        Ok(changed)
    }

    fn collect_group(
        &self,
        report: &mut Report,
        sidecar: &Mutex<SidecarClient>,
        owner: String,
        members: Vec<ComparePair>,
    ) -> bool {
        let differs = members
            .iter()
            .any(|pair| pair.status != PairStatus::Identical);
        if differs && is_build_metadata(&owner) {
            report
                .build_metadata
                .push(format!("{}{owner}", self.left_prefix));
            return false;
        }
        let all = |status| members.iter().all(|pair| pair.status == status);
        let status = if !differs {
            Status::Identical
        } else if all(PairStatus::OnlyLeft) {
            report.removed.push(format!("{}{owner}", self.left_prefix));
            Status::Removed
        } else if all(PairStatus::OnlyRight) {
            report.added.push(format!("{}{owner}", self.right_prefix));
            Status::Added
        } else {
            let changed = members
                .iter()
                .filter(|pair| match pair.status {
                    PairStatus::Identical => false,
                    PairStatus::Different if pair.kind() == EntryKind::Class => {
                        !same_code(self.left, self.right, &pair.path, sidecar).unwrap_or(false)
                    }
                    _ => true,
                })
                .collect::<Vec<_>>();
            if changed.is_empty() {
                Status::Rebuilt
            } else {
                let change = self.describe_change(sidecar, &owner, &changed);
                report.changed.push(change);
                Status::Changed
            }
        };
        report.summary.add(status);
        !matches!(status, Status::Identical | Status::Rebuilt)
    }

    fn describe_change(
        &self,
        sidecar: &Mutex<SidecarClient>,
        owner: &str,
        changed: &[&ComparePair],
    ) -> Change {
        let path = format!("{}{owner}", self.left_prefix);
        let mut change = Change {
            path,
            classes: Vec::new(),
            view: View::Binary,
            diff: None,
            error: None,
        };
        match changed[0].kind() {
            EntryKind::Class => {}
            EntryKind::Text => {
                let text = |archive: &Archive| {
                    archive.read_entry(owner).map_err(|error| error.to_string())
                };
                match text(self.left).and_then(|left| Ok(decode(left, text(self.right)?))) {
                    Ok((left, right)) => {
                        change.view = View::Text;
                        change.diff = Some(unified_diff(&left, &right));
                    }
                    Err(error) => change.error = Some(error),
                }
                return change;
            }
            _ => return change,
        }
        if changed.len() != 1 || changed[0].path != owner {
            change.classes = changed.iter().map(|pair| pair.path.clone()).collect();
        }
        let mut attempt = |view: View, paths: &[&str]| {
            let mut diffs = String::new();
            for path in paths {
                match self.class_diff(sidecar, view, path) {
                    Ok(diff) if diff.is_empty() => {}
                    Ok(diff) if paths.len() == 1 => diffs += &diff,
                    Ok(diff) => diffs += &format!("--- {path}\n{diff}"),
                    Err(error) => {
                        change.error.get_or_insert(error);
                    }
                }
            }
            if diffs.is_empty() {
                return false;
            }
            change.view = view;
            change.diff = Some(diffs);
            true
        };
        // The outer class shows its inner classes. A class the source cannot
        // tell apart (another compiler version, say) still differs in bytecode.
        let members = changed
            .iter()
            .map(|pair| pair.path.as_str())
            .collect::<Vec<_>>();
        if attempt(View::Java, &[owner]) {
            for path in members.iter().filter(|&&path| path != owner) {
                if self.is_shown_in(sidecar, owner, path) {
                    continue;
                }
                let diff = [View::Java, View::Bytecode]
                    .into_iter()
                    .filter_map(|view| self.class_diff(sidecar, view, path).ok())
                    .find(|diff| !diff.is_empty());
                if let (Some(diff), Some(text)) = (diff, &mut change.diff) {
                    *text += &format!("--- {path}\n{diff}");
                }
            }
        } else {
            let _ = (members != [owner] && attempt(View::Java, &members))
                || attempt(View::Bytecode, &members);
        }
        change
    }

    /// Whether the Java source of `owner` contains the body of its inner class
    /// `path`. The decompiler leaves out inner classes it cannot place.
    fn is_shown_in(&self, sidecar: &Mutex<SidecarClient>, owner: &str, path: &str) -> bool {
        [self.left, self.right]
            .into_iter()
            .filter(|archive| archive.entry(path).is_some())
            .all(|archive| {
                self.class_text(archive, sidecar, View::Java, owner)
                    .is_ok_and(|source| shows_inner_class(&source, path))
            })
    }

    fn class_diff(
        &self,
        sidecar: &Mutex<SidecarClient>,
        view: View,
        path: &str,
    ) -> Result<String, String> {
        Ok(unified_diff(
            &self.class_text(self.left, sidecar, view, path)?,
            &self.class_text(self.right, sidecar, view, path)?,
        ))
    }

    fn class_text(
        &self,
        archive: &Archive,
        sidecar: &Mutex<SidecarClient>,
        view: View,
        path: &str,
    ) -> Result<String, String> {
        let Some(source_path) = archive.source_path(path) else {
            return Ok(String::new());
        };
        let mut sidecar = sidecar
            .lock()
            .map_err(|_| "sidecar lock is poisoned".to_owned())?;
        let archive_path = archive.path().display().to_string();
        if view == View::Bytecode {
            sidecar.disassemble_code(archive_path, source_path.to_owned())
        } else {
            sidecar.decompile(
                DEFAULT_DECOMPILE_ENGINE,
                archive_path,
                source_path.to_owned(),
            )
        }
    }

    fn collect_archives(
        &self,
        report: &mut Report,
        sidecar: &Mutex<SidecarClient>,
        archives: &[ComparePair],
    ) -> Result<bool, String> {
        let only = |status| {
            archives
                .iter()
                .filter(move |pair| pair.status == status)
                .map(|pair| pair.path.as_str())
        };
        let renamed =
            pair_renamed_archives(only(PairStatus::OnlyLeft), only(PairStatus::OnlyRight));
        let paired = renamed
            .pairs
            .iter()
            .flat_map(|(left, right)| [left.as_str(), right.as_str()])
            .collect::<HashSet<_>>();
        let mut changed = false;
        for pair in archives {
            let path = &pair.path;
            match pair.status {
                PairStatus::Identical => {
                    report.add_archive(path.clone(), None, Status::Identical);
                }
                PairStatus::Different => {
                    changed |= self.collect_archive(report, sidecar, path, path)?;
                }
                PairStatus::OnlyLeft if !paired.contains(path.as_str()) => {
                    let path = format!("{}{path}", self.left_prefix);
                    report.add_archive(path, None, Status::Removed);
                    changed = true;
                }
                PairStatus::OnlyRight if !paired.contains(path.as_str()) => {
                    let path = format!("{}{path}", self.right_prefix);
                    report.add_archive(path, None, Status::Added);
                    changed = true;
                }
                PairStatus::OnlyLeft | PairStatus::OnlyRight => {}
            }
        }
        for (left, right) in &renamed.pairs {
            changed |= self.collect_archive(report, sidecar, left, right)?;
        }
        for (left, right) in renamed.ambiguous {
            let prefixed = |prefix: &str, paths: Vec<String>| {
                paths
                    .into_iter()
                    .map(|path| format!("{prefix}{path}"))
                    .collect()
            };
            report.ambiguous_archives.push(Ambiguous {
                left: prefixed(&self.left_prefix, left),
                right: prefixed(&self.right_prefix, right),
            });
        }
        Ok(changed)
    }

    fn collect_archive(
        &self,
        report: &mut Report,
        sidecar: &Mutex<SidecarClient>,
        left_path: &str,
        right_path: &str,
    ) -> Result<bool, String> {
        let left_name = format!("{}{left_path}", self.left_prefix);
        let right_name = format!("{}{right_path}", self.right_prefix);
        let renamed = (left_path != right_path).then(|| right_name.clone());
        if same_entry(self.left, left_path, self.right, right_path) {
            report.add_archive(left_name, renamed, Status::Identical);
            return Ok(false);
        }
        let inner = if self.left_prefix.matches("!/").count() >= MAX_NESTING {
            Err("archives are nested too deep to compare".to_owned())
        } else {
            open_inner(self.left, left_path)
                .and_then(|left| Ok((left, open_inner(self.right, right_path)?)))
        };
        let changed = match inner {
            Ok((left, right)) => Sides {
                left: &left.archive,
                right: &right.archive,
                left_prefix: format!("{left_name}!/"),
                right_prefix: format!("{right_name}!/"),
            }
            .collect(report, sidecar)?,
            // Unreadable is not the same as unchanged.
            Err(error) => {
                report.changed.push(Change {
                    path: left_name.clone(),
                    classes: Vec::new(),
                    view: View::Binary,
                    diff: None,
                    error: Some(error),
                });
                report.summary.add(Status::Changed);
                true
            }
        };
        let status = if changed {
            Status::Changed
        } else {
            Status::Rebuilt
        };
        report.add_archive(left_name, renamed, status);
        Ok(changed)
    }
}

fn shows_inner_class(source: &str, path: &str) -> bool {
    let name = path.trim_end_matches(".class");
    let name = name.rsplit('$').next().unwrap_or(name);
    if name.bytes().all(|byte| byte.is_ascii_digit()) {
        // An anonymous class has no name in source; `new 1(` means it is missing.
        return !source.contains(&format!("new {name}(")) && !source.contains(&format!("${name}("));
    }
    // A local class is called `1Name`.
    let name = name.trim_start_matches(|character: char| character.is_ascii_digit());
    let mut words = source
        .split(|character: char| {
            !(character.is_alphanumeric() || character == '_' || character == '$')
        })
        .filter(|word| !word.is_empty());
    let mut previous = "";
    words.any(|word| {
        let declared =
            word == name && matches!(previous, "class" | "interface" | "enum" | "record");
        previous = word;
        declared
    })
}

/// Older property files are not UTF-8. Lossy decoding would turn every odd
/// character into the same one and hide the difference between them.
fn decode(left: Vec<u8>, right: Vec<u8>) -> (String, String) {
    match (std::str::from_utf8(&left), std::str::from_utf8(&right)) {
        (Ok(left), Ok(right)) => (left.to_owned(), right.to_owned()),
        _ => {
            let latin1 = |bytes: Vec<u8>| bytes.into_iter().map(char::from).collect();
            (latin1(left), latin1(right))
        }
    }
}

fn unified_diff(left: &str, right: &str) -> String {
    similar::TextDiff::configure()
        .timeout(Duration::from_secs(5))
        .diff_lines(left, right)
        .unified_diff()
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::{decode, shows_inner_class, unified_diff};

    #[test]
    fn finds_inner_classes_missing_from_the_outer_source() {
        let source = "class Order { static class Line {} enum Kind {} Object a = new 1(this); }";
        assert!(shows_inner_class(source, "p/Order$Line.class"));
        assert!(shows_inner_class(source, "p/Order$Kind.class"));
        assert!(!shows_inner_class(source, "p/Order$Lin.class"));
        assert!(!shows_inner_class(source, "p/Order$1.class"));
        assert!(shows_inner_class(source, "p/Order$2.class"));
        assert!(shows_inner_class(
            "void f() { class Job {} }",
            "Order$1Job.class"
        ));
    }

    #[test]
    fn text_that_is_not_utf8_still_shows_its_difference() {
        let (left, right) = decode(b"name=caf\xe9\n".to_vec(), b"name=caf\xe8\n".to_vec());
        let diff = unified_diff(&left, &right);
        assert!(diff.contains("-name=caf\u{e9}"), "{diff}");
        assert!(diff.contains("+name=caf\u{e8}"), "{diff}");
    }
}
