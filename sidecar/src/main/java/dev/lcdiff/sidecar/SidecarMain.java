package dev.lcdiff.sidecar;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.EOFException;
import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.PrintWriter;
import java.io.PrintStream;
import java.io.StringWriter;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collection;
import java.util.Collections;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.concurrent.atomic.AtomicReference;
import java.util.stream.Stream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import jd.core.preferences.Preferences;
import jd.core.process.DecompilerImpl;
import org.benf.cfr.reader.api.CfrDriver;
import org.benf.cfr.reader.api.OutputSinkFactory;
import org.jd.core.v1.ClassFileToJavaSourceDecompiler;
import org.jd.core.v1.api.loader.Loader;
import org.objectweb.asm.Attribute;
import org.objectweb.asm.ClassReader;
import org.objectweb.asm.ClassVisitor;
import org.objectweb.asm.FieldVisitor;
import org.objectweb.asm.Label;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;
import org.objectweb.asm.RecordComponentVisitor;
import org.objectweb.asm.util.Textifier;
import org.objectweb.asm.util.TraceClassVisitor;

public final class SidecarMain {
  private static final int MAX_FRAME_SIZE = 32 * 1024 * 1024;
  private static final ObjectMapper JSON = new ObjectMapper();

  /**
   * Leaves out debug data and stack map frames. Frames follow from the code, and reading them lets
   * ASM add labels that depend on constant pool order, so equal code would not compare equal.
   */
  private static final int CODE_ONLY = ClassReader.SKIP_DEBUG | ClassReader.SKIP_FRAMES;

  private SidecarMain() {}

  public static void main(String[] args) throws IOException {
    DataInputStream input = new DataInputStream(new BufferedInputStream(System.in));
    // Only frames may go to standard output; a library that prints would break the protocol.
    DataOutputStream output =
        new DataOutputStream(
            new BufferedOutputStream(new FileOutputStream(FileDescriptor.out)));
    System.setOut(System.err);
    while (true) {
      try {
        ObjectNode request = readFrame(input);
        writeFrame(output, handle(request));
      } catch (EOFException eof) {
        return;
      }
    }
  }

  private static ObjectNode handle(ObjectNode request) {
    String id = request.path("id").asText("");
    try {
      String action = request.path("action").asText();
      if ("ping".equals(action)) return ok(id);
      if ("cancel".equals(action)) return ok(id);
      Path archive = firstClasspath(request);
      String entry = requiredText(request, "entry");
      byte[] bytes = readEntry(archive, entry);
      if ("disassemble".equals(action)) {
        boolean debug = request.path("options").path("showLineNumbers").asBoolean(true);
        return ok(id).put("source", debug ? disassemble(bytes, 0) : codeOnly(bytes));
      }
      if ("codeHash".equals(action)) {
        // Equal for two builds of the same code: line numbers, local variable names and the
        // source file name are left out.
        byte[] hash =
            MessageDigest.getInstance("SHA-256").digest(codeOnly(bytes).getBytes("UTF-8"));
        return ok(id).put("source", HexFormat.of().formatHex(hash));
      }
      if ("decompile".equals(action)) {
        String engine = request.path("engine").asText("vineflower");
        String source = decompile(engine, archive, entry, bytes);
        return ok(id).put("source", source);
      }
      return error(id, "NotFound", "unknown action: " + action, "none");
    } catch (Throwable failure) {
      // Hostile classes overflow the stack of a decompiler; the next request can still work.
      return error(id, "EngineError", rootMessage(failure), "bytecode");
    }
  }

  private static String decompile(String engine, Path archive, String entry, byte[] bytes)
      throws Exception {
    if ("vineflower".equals(engine)) return decompileVineflower(archive, entry, bytes);
    if ("cfr".equals(engine)) return decompileCfr(archive, entry, bytes);
    if ("jdCore".equals(engine)) return decompileJdCore(archive, entry);
    if ("jdCoreV0".equals(engine)) return decompileJdCoreV0(archive, entry);
    throw new IOException("unknown decompiler engine: " + engine);
  }

  private static String decompileCfr(Path archive, String entry, byte[] bytes) throws IOException {
    Path root = Files.createTempDirectory("lcdiff-cfr-");
    try {
      Path classFile = writeClass(root, entry, bytes);
      final StringBuilder source = new StringBuilder();
      Map<String, String> options = new HashMap<String, String>();
      options.put("extraclasspath", archive.toString());
      options.put("silent", "true");
      CfrDriver driver =
          new CfrDriver.Builder()
              .withOptions(options)
              .withOutputSink(
                  new OutputSinkFactory() {
                    @Override
                    public List<SinkClass> getSupportedSinks(
                        SinkType sinkType, Collection<SinkClass> available) {
                      return Collections.singletonList(SinkClass.STRING);
                    }

                    @Override
                    public <T> Sink<T> getSink(SinkType sinkType, SinkClass sinkClass) {
                      return value -> {
                        if (sinkType == SinkType.JAVA) source.append(value);
                      };
                    }
                  })
              .build();
      driver.analyse(Collections.singletonList(classFile.toString()));
      if (source.length() == 0) throw new IOException("CFR returned no source");
      return source.toString();
    } finally {
      deleteTree(root);
    }
  }

  private static String decompileJdCore(Path archive, String entry) throws IOException {
    org.jd.core.v1.printer.PlainTextPrinter printer =
        new org.jd.core.v1.printer.PlainTextPrinter();
    new ClassFileToJavaSourceDecompiler()
        .decompile(new ArchiveLoader(archive), printer, internalName(entry));
    String source = printer.toString();
    if (source.isEmpty()) throw new IOException("JD-Core returned no source");
    return source;
  }

  private static String decompileJdCoreV0(Path archive, String entry) throws IOException {
    Preferences preferences = new Preferences();
    preferences.setRealignmentLineNumber(true);
    preferences.setShowDefaultConstructor(true);
    preferences.setShowLineNumbers(true);
    preferences.setShowPrefixThis(true);
    preferences.setUnicodeEscape(false);
    preferences.setWriteMetaData(true);
    jd.core.printer.PlainTextPrinter printer = new jd.core.printer.PlainTextPrinter();
    String source =
        printer.buildDecompiledOutput(
            new ArchiveLoader(archive), internalName(entry), preferences, new DecompilerImpl());
    if (source.isEmpty()) throw new IOException("JD-Core v0 returned no source");
    return source;
  }

  private static String decompileVineflower(Path archive, String entry, byte[] bytes)
      throws Exception {
    // Vineflower only inlines the inner classes it is given.
    Map<String, byte[]> innerClasses = readInnerClasses(archive, entry);
    try {
      return runVineflower(entry, bytes, innerClasses);
    } catch (Exception exception) {
      if (innerClasses.isEmpty()) throw exception;
      // One unreadable inner class fails the whole run; the outer class is still worth showing.
      return runVineflower(entry, bytes, Collections.<String, byte[]>emptyMap());
    }
  }

  private static String runVineflower(
      String entry, byte[] bytes, Map<String, byte[]> innerClasses) throws Exception {
    Path root = Files.createTempDirectory("lcdiff-vineflower-");
    Path destination = Files.createDirectory(root.resolve("out"));
    try {
      requirePlainName(bytes);
      Path classFile = writeClass(Files.createDirectory(root.resolve("0")), entry, bytes);
      List<String> args = new ArrayList<String>();
      args.add(classFile.toString());
      for (Map.Entry<String, byte[]> inner : innerClasses.entrySet()) {
        requirePlainName(inner.getValue());
        // One folder each: `A$b` and `A$B` are the same file on most Macs and PCs.
        Path folder = Files.createDirectory(root.resolve(String.valueOf(args.size())));
        args.add(writeClass(folder, inner.getKey(), inner.getValue()).toString());
      }
      args.add(destination.toString());
      Class<?> cli = Class.forName("org.jetbrains.java.decompiler.main.decompiler.ConsoleDecompiler");
      Method main = cli.getMethod("main", String[].class);
      PrintStream stdout = System.out;
      try {
        System.setOut(new PrintStream(new ByteArrayOutputStream()));
        main.invoke(null, (Object) args.toArray(new String[0]));
      } finally {
        System.setOut(stdout);
      }
      String javaName = classFile.getFileName().toString().replaceFirst("\\.class$", ".java");
      try (Stream<Path> files = Files.walk(destination)) {
        Path javaFile =
            files.filter(path -> path.getFileName().toString().equals(javaName))
                .findFirst()
                .orElseThrow(() -> new IOException("Vineflower returned no source"));
        return new String(Files.readAllBytes(javaFile), "UTF-8");
      }
    } catch (InvocationTargetException exception) {
      throw new IOException(rootMessage(exception.getCause()), exception);
    } finally {
      deleteTree(root);
    }
  }

  private static String disassemble(byte[] bytes, int parsingOptions) {
    StringWriter output = new StringWriter();
    new ClassReader(bytes)
        .accept(new TraceClassVisitor(null, new Textifier(), new PrintWriter(output)), parsingOptions);
    return output.toString();
  }

  /** Vineflower names its output after the class, so the name must not lead out of the folder. */
  private static void requirePlainName(byte[] bytes) throws IOException {
    String name = new ClassReader(bytes).getClassName();
    if (name.startsWith("/")
        || name.indexOf('\\') >= 0
        || name.indexOf(':') >= 0
        || Arrays.asList(name.split("/")).contains("..")) {
      throw new IOException("unsafe class name: " + name);
    }
  }

  /**
   * The disassembly without debug data, plus what a program can still read at run time: parameter
   * names kept by {@code -parameters} and attributes ASM does not know.
   */
  private static String codeOnly(byte[] bytes) {
    ClassReader reader = new ClassReader(bytes);
    RuntimeData names = new RuntimeData();
    reader.accept(names, ClassReader.SKIP_FRAMES);
    Attribute[] prototypes =
        names.attributes.keySet().stream().map(RawAttribute::new).toArray(Attribute[]::new);
    RuntimeData data = new RuntimeData();
    reader.accept(data, prototypes, ClassReader.SKIP_FRAMES);
    StringBuilder code = new StringBuilder(disassemble(bytes, CODE_ONLY));
    for (String line : data.parameters) code.append(line).append('\n');
    for (Map.Entry<String, List<String>> attribute : data.attributes.entrySet()) {
      for (String content : attribute.getValue()) {
        code.append("// attribute ").append(attribute.getKey());
        code.append(' ').append(content).append('\n');
      }
    }
    return code.toString();
  }

  private static String internalName(String entry) throws IOException {
    if (!entry.endsWith(".class")) throw new IOException("entry is not a class file: " + entry);
    return entry.substring(0, entry.length() - ".class".length());
  }

  private static String classEntry(String internalName) {
    return internalName.endsWith(".class") ? internalName : internalName + ".class";
  }

  private static Path firstClasspath(JsonNode request) throws IOException {
    JsonNode classpath = request.path("classpath");
    if (!classpath.isArray() || classpath.size() == 0) {
      throw new IOException("classpath must contain the source archive");
    }
    return Paths.get(classpath.get(0).asText());
  }

  private static String requiredText(JsonNode request, String field) throws IOException {
    String value = request.path(field).asText("");
    if (value.isEmpty()) throw new IOException(field + " is required");
    return value;
  }

  private static byte[] readEntry(Path source, String entry) throws IOException {
    byte[] bytes = readOptionalEntry(source, entry);
    if (bytes == null) throw new IOException("entry not found: " + entry);
    return bytes;
  }

  private static Map<String, byte[]> readInnerClasses(Path source, String entry)
      throws IOException {
    String prefix = internalName(entry) + "$";
    Map<String, byte[]> classes = new TreeMap<String, byte[]>();
    if (isClassFile(source, entry)) return classes;
    if (Files.isDirectory(source)) {
      String folder = entry.substring(0, entry.lastIndexOf('/') + 1);
      try (Stream<Path> files = Files.list(source.resolve(folder))) {
        for (Path file : (Iterable<Path>) files::iterator) {
          String name = folder + file.getFileName();
          if (name.startsWith(prefix) && name.endsWith(".class")) {
            byte[] bytes = readOptionalEntry(source, name);
            if (bytes != null) classes.put(name, bytes);
          }
        }
      }
      return classes;
    }
    try (ZipFile zip = new ZipFile(source.toFile())) {
      for (ZipEntry candidate : Collections.list(zip.entries())) {
        String name = candidate.getName();
        if (name.startsWith(prefix) && name.endsWith(".class")) {
          classes.put(name, readClass(zip.getInputStream(candidate)));
        }
      }
    }
    return classes;
  }

  /** Reads from an archive, a folder, or a class file that was opened on its own. */
  private static byte[] readOptionalEntry(Path source, String entry) throws IOException {
    if (isClassFile(source, entry)) return readClass(Files.newInputStream(source));
    if (Files.isDirectory(source)) {
      Path file = source.resolve(entry);
      if (!Files.isRegularFile(file)) return null;
      if (!file.toRealPath().startsWith(source.toRealPath())) {
        throw new IOException("entry is outside the opened folder: " + entry);
      }
      return readClass(Files.newInputStream(file));
    }
    try (ZipFile zip = new ZipFile(source.toFile())) {
      ZipEntry zipEntry = zip.getEntry(entry);
      if (zipEntry == null) return null;
      return readClass(zip.getInputStream(zipEntry));
    }
  }

  private static boolean isClassFile(Path source, String entry) {
    return entry.endsWith(".class")
        && source.getFileName() != null
        && source.getFileName().toString().equals(entry)
        && Files.isRegularFile(source);
  }

  private static byte[] readClass(InputStream input) throws IOException {
    try (InputStream stream = input) {
      byte[] bytes = stream.readNBytes(MAX_FRAME_SIZE + 1);
      if (bytes.length > MAX_FRAME_SIZE) throw new IOException("class file is too large");
      return bytes;
    }
  }

  private static Path writeClass(Path root, String entry, byte[] bytes) throws IOException {
    Path path = root.resolve(entry).normalize();
    if (!path.startsWith(root)) throw new IOException("entry escapes temporary directory");
    Files.createDirectories(path.getParent());
    Files.write(path, bytes);
    return path;
  }

  private static ObjectNode ok(String id) {
    ObjectNode response = JSON.createObjectNode();
    response.put("id", id);
    response.put("ok", true);
    response.set("warnings", JSON.createArrayNode());
    return response;
  }

  private static ObjectNode error(String id, String kind, String message, String fallback) {
    ObjectNode response = JSON.createObjectNode();
    response.put("id", id);
    response.put("ok", false);
    response.put("errorKind", kind);
    response.put("message", message);
    response.put("fallback", fallback);
    return response;
  }

  private static ObjectNode readFrame(DataInputStream input) throws IOException {
    int length = input.readInt();
    if (length < 0 || length > MAX_FRAME_SIZE) throw new IOException("invalid frame length");
    byte[] bytes = new byte[length];
    input.readFully(bytes);
    return (ObjectNode) JSON.readTree(bytes);
  }

  private static void writeFrame(DataOutputStream output, ObjectNode response) throws IOException {
    byte[] bytes = JSON.writeValueAsBytes(response);
    if (bytes.length > MAX_FRAME_SIZE) {
      String id = response.path("id").asText();
      bytes =
          JSON.writeValueAsBytes(
              error(id, "EngineError", "the result is too large to show", "none"));
    }
    output.writeInt(bytes.length);
    output.write(bytes);
    output.flush();
  }

  private static void deleteTree(Path root) {
    if (root == null) return;
    try (Stream<Path> files = Files.walk(root)) {
      files.sorted((left, right) -> right.compareTo(left))
          .forEach(path -> {
            try {
              Files.deleteIfExists(path);
            } catch (IOException ignored) {
              // Best-effort cleanup only.
            }
          });
    } catch (IOException ignored) {
      // Best-effort cleanup only.
    }
  }

  private static String rootMessage(Throwable exception) {
    Throwable current = exception;
    while (current.getCause() != null) current = current.getCause();
    return current.getMessage() == null ? current.toString() : current.getMessage();
  }

  /** Keeps the bytes of an attribute that ASM only knows by name. */
  private static final class RawAttribute extends Attribute {
    private String content = "";

    RawAttribute(String type) {
      super(type);
    }

    @Override
    protected Attribute read(
        ClassReader reader,
        int offset,
        int length,
        char[] buffer,
        int codeOffset,
        Label[] labels) {
      RawAttribute attribute = new RawAttribute(type);
      byte[] bytes = new byte[length];
      for (int index = 0; index < length; index++) {
        bytes[index] = (byte) reader.readByte(offset + index);
      }
      attribute.content = HexFormat.of().formatHex(bytes);
      return attribute;
    }
  }

  /** Collects parameter names and unknown attributes, each with the member it belongs to. */
  private static final class RuntimeData extends ClassVisitor {
    private final List<String> parameters = new ArrayList<String>();
    private final Map<String, List<String>> attributes = new TreeMap<String, List<String>>();

    RuntimeData() {
      super(Opcodes.ASM9);
    }

    private void add(String owner, Attribute attribute) {
      String content = attribute instanceof RawAttribute ? ((RawAttribute) attribute).content : "";
      attributes
          .computeIfAbsent(attribute.type, type -> new ArrayList<String>())
          .add(owner + " " + content);
    }

    @Override
    public void visitAttribute(Attribute attribute) {
      add("class", attribute);
    }

    @Override
    public FieldVisitor visitField(
        int access, String name, String descriptor, String signature, Object value) {
      return new FieldVisitor(Opcodes.ASM9) {
        @Override
        public void visitAttribute(Attribute attribute) {
          add(name, attribute);
        }
      };
    }

    @Override
    public RecordComponentVisitor visitRecordComponent(
        String name, String descriptor, String signature) {
      return new RecordComponentVisitor(Opcodes.ASM9) {
        @Override
        public void visitAttribute(Attribute attribute) {
          add(name, attribute);
        }
      };
    }

    @Override
    public MethodVisitor visitMethod(
        int access, String name, String descriptor, String signature, String[] exceptions) {
      return new MethodVisitor(Opcodes.ASM9) {
        @Override
        public void visitParameter(String parameter, int parameterAccess) {
          parameters.add(
              "// parameter " + name + descriptor + " " + parameter + " " + parameterAccess);
        }

        @Override
        public void visitAttribute(Attribute attribute) {
          add(name + descriptor, attribute);
        }
      };
    }
  }

  private static final class ArchiveLoader implements Loader {
    private final Path archive;

    ArchiveLoader(Path archive) {
      this.archive = archive;
    }

    @Override
    public byte[] load(String internalName) throws IOException {
      return readOptionalEntry(archive, classEntry(internalName));
    }

    @Override
    public boolean canLoad(String internalName) {
      try {
        return readOptionalEntry(archive, classEntry(internalName)) != null;
      } catch (IOException ignored) {
        return false;
      }
    }
  }
}
