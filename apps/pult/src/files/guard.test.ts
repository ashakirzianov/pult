// Run with `node --test src/files/guard.test.ts`.
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { Event } from "@codingame/monaco-vscode-api/vscode/vs/base/common/event";
import { Disposable } from "@codingame/monaco-vscode-api/vscode/vs/base/common/lifecycle";
import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import {
  createFileSystemProviderError,
  FileSystemProviderCapabilities,
  FileSystemProviderErrorCode,
  FileType,
  type IFileSystemProviderWithFileReadWriteCapability,
  type IStat,
} from "@codingame/monaco-vscode-api/vscode/vs/platform/files/common/files";
import { IFileService } from "@codingame/monaco-vscode-api/vscode/vs/platform/files/common/files.service";
import { SyncDescriptor } from "@codingame/monaco-vscode-api/vscode/vs/platform/instantiation/common/descriptors";
import { InstantiationService } from "@codingame/monaco-vscode-api/vscode/vs/platform/instantiation/common/instantiationService";
import { ServiceCollection } from "@codingame/monaco-vscode-api/vscode/vs/platform/instantiation/common/serviceCollection";
import { NullLogService } from "@codingame/monaco-vscode-api/vscode/vs/platform/log/common/log";
import { ILogService } from "@codingame/monaco-vscode-api/vscode/vs/platform/log/common/log.service";
import { FileService } from "@codingame/monaco-vscode-files-service-override/vscode/vs/platform/files/common/fileService";

import { guardMoveCopy } from "./guard.ts";
import { PULT_SCHEME } from "./paths.ts";

/** Files under `/a` and `/b`, every call that changes them recorded. */
class RecordingProvider implements IFileSystemProviderWithFileReadWriteCapability {
  readonly capabilities =
    FileSystemProviderCapabilities.FileReadWrite | FileSystemProviderCapabilities.PathCaseSensitive;
  readonly onDidChangeCapabilities = Event.None;
  readonly onDidChangeFile = Event.None;
  readonly files = new Map<string, string>([
    ["/a/x", "a's x"],
    ["/a/y", "a's y"],
    ["/b/x", "b's x"],
  ]);
  readonly calls: Array<string> = [];

  watch() {
    return Disposable.None;
  }

  async stat(resource: URI): Promise<IStat> {
    const folder = [...this.files.keys()].some((path) => path.startsWith(`${resource.path}/`));
    if (!folder && !this.files.has(resource.path)) {
      throw createFileSystemProviderError("missing", FileSystemProviderErrorCode.FileNotFound);
    }
    return { type: folder ? FileType.Directory : FileType.File, ctime: 0, mtime: 0, size: 0 };
  }

  async readdir(): Promise<Array<[string, FileType]>> {
    return [];
  }

  async readFile(resource: URI): Promise<Uint8Array> {
    return new TextEncoder().encode(this.files.get(resource.path));
  }

  async writeFile(resource: URI, content: Uint8Array): Promise<void> {
    this.calls.push(`write ${resource.path}`);
    this.files.set(resource.path, new TextDecoder().decode(content));
  }

  async mkdir(resource: URI): Promise<void> {
    this.calls.push(`mkdir ${resource.path}`);
  }

  async delete(resource: URI): Promise<void> {
    this.calls.push(`delete ${resource.path}`);
    this.files.delete(resource.path);
  }

  async rename(from: URI, to: URI): Promise<void> {
    this.calls.push(`rename ${from.path} ${to.path}`);
    this.files.set(to.path, this.files.get(from.path) ?? "");
    this.files.delete(from.path);
  }
}

const MESSAGE = "Pult moves entries only within one workspace folder.";
const pult = (path: string) => URI.from({ scheme: PULT_SCHEME, authority: "env", path });
const folderOf = (resource: URI) => resource.path.split("/")[1];

/** The file service as the workbench holds it: the instantiation service's lazy proxy, a method already read through it. */
function setup() {
  const services = new ServiceCollection(
    [ILogService, new NullLogService()],
    [IFileService, new SyncDescriptor(FileService, [], true)],
  );
  const fileService = new InstantiationService(services).invokeFunction((accessor) =>
    accessor.get(IFileService),
  );
  void fileService.move;
  const provider = new RecordingProvider();
  fileService.registerProvider(PULT_SCHEME, provider);
  const refuseAcross = async (source: URI, target: URI) => {
    if (folderOf(source) !== folderOf(target)) {
      throw createFileSystemProviderError(MESSAGE, FileSystemProviderErrorCode.NoPermissions);
    }
  };
  // As `WorkspaceFiles.checkCopy` refuses a copy into itself.
  const refuseIntoItself = async (source: URI, target: URI) => {
    await refuseAcross(source, target);
    if (`${target.path}/`.startsWith(`${source.path}/`)) {
      throw createFileSystemProviderError("into itself", FileSystemProviderErrorCode.NoPermissions);
    }
  };
  guardMoveCopy(fileService, { checkMove: refuseAcross, checkCopy: refuseIntoItself });
  return { fileService, provider };
}

NodeTest.describe("The move and copy guard on the workbench's file service", () => {
  NodeTest.it("refuses a move the files refuse before the target is deleted", async () => {
    const { fileService, provider } = setup();

    const asked = await fileService.canMove(pult("/a/x"), pult("/b/x"), true);
    NodeAssert.ok(asked instanceof Error);
    NodeAssert.match(asked.message, /only within one workspace folder/);
    for (const refused of [
      fileService.move(pult("/a/x"), pult("/b/x"), true),
      fileService.copy(pult("/a/x"), pult("/b/x"), true),
    ]) {
      await NodeAssert.rejects(refused, /only within one workspace folder/);
    }
    NodeAssert.deepEqual(provider.calls, []);
    NodeAssert.equal(provider.files.get("/b/x"), "b's x");
    NodeAssert.equal(provider.files.get("/a/x"), "a's x");
  });

  NodeTest.it("leaves a move the files allow to the workbench, Replace and all", async () => {
    const { fileService, provider } = setup();

    NodeAssert.equal(await fileService.canMove(pult("/a/x"), pult("/a/y"), true), true);
    // A copy onto itself stays the workbench's no-op.
    NodeAssert.equal(await fileService.canCopy(pult("/a/y"), pult("/a/y"), true), true);
    await fileService.copy(pult("/a/y"), pult("/a/y"), true);
    // Without overwrite, the workbench's own conflict, which asks Replace.
    NodeAssert.ok((await fileService.canMove(pult("/a/x"), pult("/a/y"), false)) instanceof Error);
    await fileService.move(pult("/a/x"), pult("/a/y"), true);

    NodeAssert.deepEqual(provider.calls, ["delete /a/y", "rename /a/x /a/y"]);
    NodeAssert.equal(provider.files.get("/a/y"), "a's x");
  });
});
