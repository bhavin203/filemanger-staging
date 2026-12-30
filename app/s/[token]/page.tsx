import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { readSharedItem } from '../../../src/folder-shares';
import { ApiError } from '../../../src/server';

export const metadata: Metadata = {
  title: 'Shared item',
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
};

export default async function SharedItemPage({ params, searchParams }: {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ parentId?: string | string[]; cursor?: string | string[] }>;
}) {
  const { token } = await params;
  const { parentId, cursor } = await searchParams;
  const page = await readSharedItem(token, parentId ?? null, cursor ?? null).catch(error => {
    if (error instanceof ApiError && error.status < 500) notFound();
    throw error;
  });
  const sharePath = `/s/${token}`;
  if (page.file) {
    return (
      <main style={{ maxWidth: 680, margin: '48px auto', padding: '0 24px', overflowWrap: 'anywhere' }}>
        <h1>{page.file.name}</h1>
        <a href={`${sharePath}/download/${page.file.id}`}>Download file</a>
      </main>
    );
  }
  const folderPath = (id: string) => id === page.rootFolderId ? sharePath : `${sharePath}?parentId=${id}`;
  const nextPageParams = new URLSearchParams({ parentId: page.folder.id, cursor: page.nextCursor ?? '' });

  return (
    <main style={{ maxWidth: 680, margin: '48px auto', padding: '0 24px', overflowWrap: 'anywhere' }}>
      {page.folder.parentId && <a href={folderPath(page.folder.parentId)}>Parent folder</a>}
      <h1>{page.folder.name}</h1>
      {page.folder.id === page.rootFolderId && <a href={`${sharePath}/download`}>Download folder as ZIP</a>}
      {page.entries.length === 0 ? <p>This folder is empty.</p> : (
        <ul style={{ paddingLeft: 24, lineHeight: 2 }}>
          {page.entries.map(entry => (
            <li key={entry.id}>
              {entry.kind === 'FOLDER'
                ? <a href={folderPath(entry.id)}>{entry.name}/</a>
                : <a href={`${sharePath}/download/${entry.id}`}>{entry.name}</a>}
            </li>
          ))}
        </ul>
      )}
      {page.nextCursor && <a href={`${sharePath}?${nextPageParams}`}>Next page</a>}
    </main>
  );
}
