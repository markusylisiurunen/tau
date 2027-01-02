export type ReadFileChunkOptions = { offset: number; size: number; fileId?: string };

export type StageFileOperation =
  | { type: "prepare" }
  | { type: "create"; token: string }
  | { type: "append"; token: string; data: string }
  | { type: "commit"; requestedPath: string; token: string; version: string | null; bytes: number }
  | { type: "discard"; token: string };

// Both functions also run verbatim in the Sprite worker and the SDK's Node helper.
export async function readFileChunk(path: string, { offset, size, fileId }: ReadFileChunkOptions) {
  const fs = await import("node:fs/promises");
  const file = await fs.open(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error(`Not a regular file: ${path}`);
    const id = `${stat.dev}:${stat.ino}`;
    if ((fileId !== undefined && fileId !== id) || (stat.size && offset > stat.size))
      throw new Error(`File changed during read: ${path}`);
    const buffer = Buffer.allocUnsafe(stat.size ? size : size + 1);
    let length = 0;
    // Short reads can split a UTF-8 character. Some virtual files report size zero throughout.
    while (length < buffer.length) {
      const { bytesRead } = await file.read(
        buffer,
        length,
        buffer.length - length,
        offset + length,
      );
      if (!bytesRead) {
        if (offset + length < stat.size || (offset > 0 && !stat.size && !length))
          throw new Error(`Unexpected EOF: ${path}`);
        break;
      }
      length += bytesRead;
      if (stat.size && offset + length >= stat.size) break;
    }
    return {
      fileId: id,
      data: buffer.toString("base64", 0, Math.min(size, length)),
      done: stat.size ? offset + length >= stat.size : length <= size,
    };
  } finally {
    await file.close();
  }
}

export async function stageFile(path: string, operation: StageFileOperation) {
  const fs = await import("node:fs/promises");
  const { basename, dirname, isAbsolute, join, resolve } = await import("node:path");
  path = resolve(path);
  async function destination(file: string) {
    try {
      return await fs.lstat(file, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return undefined;
    }
  }
  const version = (stat: Awaited<ReturnType<typeof destination>>) =>
    stat ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : null;

  async function resolveDestination(requestedPath: string) {
    let candidate = requestedPath;
    for (let links = 0; ; links++) {
      const parent = await fs.realpath(dirname(candidate));
      const file = join(parent, basename(candidate));
      const existing = await destination(file);
      if (!existing?.isSymbolicLink()) return { file, existing };
      if (links === 40) throw new Error(`Too many symbolic links: ${requestedPath}`);
      const target = await fs.readlink(file);
      // Splitting the target into parent and basename would drop the directory requirement.
      if (target.endsWith("/") || basename(target) === "." || basename(target) === "..")
        throw new Error(`Not a regular file: ${target}`);
      candidate = isAbsolute(target) ? target : `${parent}/${target}`;
    }
  }

  if (operation.type === "prepare") {
    await fs.mkdir(dirname(path), { recursive: true });
    const { file, existing } = await resolveDestination(path);
    if (existing) {
      if (!existing.isFile()) throw new Error(`Not a regular file: ${file}`);
      await fs.access(file, fs.constants.W_OK);
    }
    return { path: file, requestedPath: path, version: version(existing) };
  }

  const temp = join(dirname(path), `.tau-${operation.token}.tmp`);
  if (operation.type === "create") {
    await fs.writeFile(temp, "", { flag: "wx", mode: 0o600 });
  } else if (operation.type === "discard") {
    await fs.rm(temp, { force: true });
  } else {
    const file = await fs.open(
      temp,
      fs.constants.O_WRONLY |
        fs.constants.O_APPEND |
        fs.constants.O_NOFOLLOW |
        fs.constants.O_NONBLOCK,
    );
    try {
      const staged = await file.stat();
      if (!staged.isFile() || staged.nlink !== 1) throw new Error(`Invalid staged file: ${path}`);
      if (operation.type === "append") {
        await file.writeFile(Buffer.from(operation.data, "base64"));
        return null;
      }
      if (staged.size !== operation.bytes) throw new Error(`Staged file changed: ${path}`);
      const existing = await destination(path);
      if (version(existing) !== operation.version)
        throw new Error(`File changed during write: ${path}`);
      if (existing) {
        await fs.access(path, fs.constants.W_OK);
        const uid = Number(existing.uid),
          gid = Number(existing.gid);
        if (uid !== staged.uid || gid !== staged.gid) await file.chown(uid, gid);
      }
      await file.chmod(existing ? Number(existing.mode) & 0o777 : 0o666 & ~process.umask());
    } finally {
      await file.close();
    }
    const current = await resolveDestination(operation.requestedPath);
    if (current.file !== path || version(current.existing) !== operation.version)
      throw new Error(`File changed during write: ${operation.requestedPath}`);
    if (operation.version === null) {
      // A link publishes atomically without overwriting a file created since prepare.
      await fs.link(temp, path);
      await fs.unlink(temp);
    } else {
      await fs.rename(temp, path);
    }
  }
  return null;
}
