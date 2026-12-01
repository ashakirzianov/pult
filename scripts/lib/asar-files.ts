import { extractFile, listPackage, statFile } from "@electron/asar";

/** The files inside an asar archive. Those it leaves unpacked beside it are files of their own. */
export const asarFiles = (archive: string) =>
  listPackage(archive, { isPack: false })
    .map((entry) => entry.slice(1))
    .filter((path) => {
      const stat = statFile(archive, path, false);
      return "size" in stat && stat.unpacked !== true;
    })
    .map((path) => ({ path, read: () => extractFile(archive, path, false) }));
