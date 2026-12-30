// Where test reports are written: a folder the coach picks once. A page cannot name a path itself; the browser only
// gives it a folder the person chose. Kept in a database of its own, so that the squad's needs no new version.

import { openDB } from 'idb';

type Folder = FileSystemDirectoryHandle & {
  queryPermission?: (o: { mode: 'readwrite' }) => Promise<PermissionState>;
  requestPermission?: (o: { mode: 'readwrite' }) => Promise<PermissionState>;
};
type Picker = (o: { id: string; mode: 'readwrite' }) => Promise<Folder>;

const picker = () => (window as unknown as { showDirectoryPicker?: Picker }).showDirectoryPicker;
export const canPickFolder = () => !!picker();

const db = () => openDB('ghostlane-report-folder', 1, { upgrade: (d) => void d.createObjectStore('folder') });

export const forgetReportFolder = async () => (await db()).delete('folder', 'reports');

/** Writes the file into the chosen folder, asking for one the first time. The folder's name, or null if it was not
 *  written (no folder access in this browser, or refused): the caller then downloads it. */
export async function saveToReportFolder(blob: Blob, name: string): Promise<string | null> {
  const pick = picker();
  if (!pick) return null;
  try {
    let folder = (await (await db()).get('folder', 'reports')) as Folder | undefined;
    if (!folder) {
      folder = await pick.call(window, { id: 'ghostlane-reports', mode: 'readwrite' });
      await (await db()).put('folder', folder, 'reports');
    }
    const mode = { mode: 'readwrite' } as const;
    if (folder.queryPermission && (await folder.queryPermission(mode)) !== 'granted' && (await folder.requestPermission?.(mode)) !== 'granted') return null;
    const out = await (await folder.getFileHandle(name, { create: true })).createWritable();
    await out.write(blob);
    await out.close();
    return folder.name;
  } catch (e) {
    // A folder that was moved or deleted is asked for again next time.
    if (e instanceof DOMException && e.name === 'NotFoundError') await forgetReportFolder();
    return null;
  }
}
