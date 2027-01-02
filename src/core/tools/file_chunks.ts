export type ReadFileChunkOptions = { offset: number; size: number; fileId?: string };

export type StageFileOperation =
  | { type: "prepare" }
  | { type: "create"; token: string }
  | { type: "append"; token: string; data: string }
  | { type: "commit"; token: string; version: string | null; bytes: number }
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
  async function destination() {
    try {
      return await fs.lstat(path, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return undefined;
    }
  }
  const version = (stat: Awaited<ReturnType<typeof destination>>) =>
    stat ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : null;

  if (operation.type === "prepare") {
    await fs.mkdir(dirname(path), { recursive: true });
    let existing = await destination();
    for (let links = 0; existing?.isSymbolicLink(); links++) {
      if (links === 40) throw new Error(`Too many symbolic links: ${path}`);
      const target = await fs.readlink(path);
      const absolute = isAbsolute(target) ? target : `${dirname(path)}/${target}`;
      path = join(await fs.realpath(dirname(absolute)), basename(absolute));
      existing = await destination();
    }
    if (existing) {
      if (!existing.isFile()) throw new Error(`Not a regular file: ${path}`);
      await fs.access(path, fs.constants.W_OK);
    }
    return { path, version: version(existing) };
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
      const existing = await destination();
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
    if (operation.version === null) {
      // A link publishes atomically without overwriting a file created since prepare.
      await fs.link(temp, path);
      await fs.unlink(temp);
    } else {
      if (version(await destination()) !== operation.version)
        throw new Error(`File changed during write: ${path}`);
      await fs.rename(temp, path);
    }
  }
  return null;
}
