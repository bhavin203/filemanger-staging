import { ZipWriter } from '@zip.js/zip.js';
import { readSharedArchive } from './folder-shares';
import { ApiError, attachmentDisposition, failure, readObjectStream, requireStorage } from './server';

function archiveSegment(name: string) {
  if (!name || /[/\\\u0000-\u001f\u007f]/u.test(name)) {
    throw new ApiError(409, 'INVALID_ARCHIVE_PATH', 'A shared item has a name that cannot be archived.');
  }
  // Escape Windows path separators and trailing characters that extractors may drop.
  return name.replace(/%/g, '%25').replace(/:/g, '%3A')
    .replace(/[. ]+$/, suffix => suffix.replace(/\./g, '%2E').replace(/ /g, '%20'));
}

export async function downloadFolderArchive(req: Request, { params }: { params: Promise<{ token: string }> }) {
  try {
    const { token } = await params;
    const rows = await readSharedArchive(token);
    const entries = rows.map(row => ({
      path: row.path.map(archiveSegment).join('/'),
      file: row.kind === 'FILE',
      objectKey: row.objectKey,
    }));
    if (entries.some(entry => entry.file)) requireStorage();

    const output = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>();
    const writer = output.writable.getWriter();
    const clientClosed = new AbortController();
    const signal = AbortSignal.any([req.signal, clientClosed.signal]);
    void writer.closed.catch(reason => clientClosed.abort(reason));
    const zip = new ZipWriter(new WritableStream({
      write: chunk => writer.write(chunk),
      close: () => writer.close(),
    }), { level: 0, useWebWorkers: false });

    async function writeArchive() {
      for (const entry of entries) {
        signal.throwIfAborted();
        if (!entry.file) {
          await zip.add(entry.path, undefined, { directory: true, signal });
        } else {
          if (!entry.objectKey) throw new ApiError(502, 'R2_READ_FAILED', 'Could not read the file from storage.');
          const { stream, size } = await readObjectStream(entry.objectKey, signal);
          await zip.add(entry.path, stream, { signal, uncompressedSize: size });
        }
      }
      await zip.close();
    }

    void writeArchive().catch(async error => {
      if (!signal.aborted) failure(error, 'folder_archive');
      clientClosed.abort(error);
      await writer.abort(new Error('Folder download interrupted.')).catch(() => {});
    });

    return new Response(output.readable, {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': attachmentDisposition(`${rows[0].path[0]}.zip`),
        'Cache-Control': 'private, no-store',
        'Referrer-Policy': 'no-referrer',
      },
    });
  } catch (error) { return failure(error); }
}
