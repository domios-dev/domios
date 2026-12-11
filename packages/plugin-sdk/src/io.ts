import type { DirEntry, ExecOpts, ExecPollResult, FetchOpts, FetchResult } from "./host";

type IoAuthoring<T> = T extends {op: "sqliteQuery"} ? Omit<T, "params"> & {params?: unknown[] | null} : T;

export type HostIoRequest =
  | IoAuthoring<import("./wireViews").OptionalWireCases<import("./gen/HostIoRequest").HostIoRequest, "suffix" | "params" | "nullable" | "close">>
  | { op: "execWrite"; id: string; data: string; close?: boolean }
  | { op: "awaitJob"; job: string };

export type HostIoSteps<T> = Generator<HostIoRequest, T, unknown>;

/** A UTF-8-safe byte window; the next read starts at `offset + bytes`. */
export interface FileRange {
  text: string;
  /** Byte offset where `text` starts: the requested offset moved past a split code point. */
  offset: number;
  /** Raw bytes consumed from `offset`; a trailing partial code point is left for the next read. */
  bytes: number;
  size: number;
  eof: boolean;
}

export interface HostIoFs {
  readFile(path: string): HostIoSteps<string | null>;
  readFileHead(path: string, maxBytes: number): HostIoSteps<string | null>;
  readFileTail(path: string, maxBytes: number): HostIoSteps<string | null>;
  /** Hosts before 1.24.1 lack it; detect with `typeof host.io.fs.readFileRange === "function"`. `maxBytes` is at most 4 MiB; 4 or more always advances `offset + bytes`. */
  readFileRange?(path: string, offset: number, maxBytes: number): HostIoSteps<FileRange | null>;
  /** Hosts before 1.24.1 lack it; `null` for a missing, denied or non-regular file. */
  fileSize?(path: string): HostIoSteps<number | null>;
  writeFile(path: string, contents: string): HostIoSteps<boolean>;
  writeFileAtomic(path: string, contents: string): HostIoSteps<boolean>;
  /** Create+append; `true` only when every byte was written. Hosts before 1.24.1 lack it. */
  appendFile?(path: string, contents: string): HostIoSteps<boolean>;
  lockFile(path: string): HostIoSteps<string | null>;
  unlockFile(id: string): HostIoSteps<boolean>;
  removeFile(path: string): HostIoSteps<boolean>;
  makeDirs(path: string): HostIoSteps<boolean>;
  fileExists(path: string): HostIoSteps<boolean>;
  isSymlink(path: string): HostIoSteps<boolean | null>;
  canonicalPath(path: string): HostIoSteps<string | null>;
  writeTempFile(contents: string, suffix?: string): HostIoSteps<string | null>;
  readDir(path: string): HostIoSteps<DirEntry[]>;
  listChildDirs(path: string): HostIoSteps<string[] | null>;
  walkDir(path: string, maxDepth?: number): HostIoSteps<DirEntry[]>;
  sqliteQuery<T = Record<string, unknown>>(db: string, sql: string, params?: unknown[] | null): HostIoSteps<T[]>;
  sqliteQueryNullable<T = Record<string, unknown>>(db: string, sql: string, params?: unknown[] | null): HostIoSteps<T[] | null>;
  readJson<T = unknown>(path: string): HostIoSteps<T | null>;
  writeJson(path: string, value: unknown): HostIoSteps<boolean>;
}

export interface HostIo {
  <T>(request: HostIoRequest, then: (value: unknown) => T): T;
  run<T>(steps: HostIoSteps<T>): T;
  fs: HostIoFs;
  surface: {
    /** Calls a host-owned native surface; JavaScript view dispatch is refused. */
    call(verb: string, argsJson: string): HostIoSteps<string>;
  };
  exec(options: ExecOpts): HostIoSteps<ExecPollResult>;
  fetch(options: FetchOpts): HostIoSteps<FetchResult>;
}
