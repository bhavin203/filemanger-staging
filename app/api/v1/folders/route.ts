import { z } from 'zod';
import { atomic, body } from '../../../../src/account';
import { ApiError, db, failure, input, json, owner } from '../../../../src/server';

const folderInput = input.pick({ name: true, parentId: true }).strict();

export async function POST(req: Request) {
  try {
    const user = await owner(req);
    const parsed = folderInput.safeParse(await body(req));
    if (!parsed.success) throw new ApiError(400, 'INVALID_INPUT', 'Provide a folder name and optional parentId.');
    const { name, parentId } = parsed.data;
    const folder = await atomic(async client => {
      await client.query('SELECT 1 FROM storage_accounts WHERE user_id=$1 FOR UPDATE', [user]);
      const { rows: [created] } = await client.query(`
        INSERT INTO nodes(id,user_id,parent_id,kind,name)
        SELECT gen_random_uuid(),$1,$2,'FOLDER',$3
        WHERE $2::uuid IS NULL OR EXISTS (
          SELECT 1 FROM nodes WHERE id=$2 AND user_id=$1 AND kind='FOLDER' AND state='ACTIVE'
        )
        RETURNING id,name,parent_id AS "parentId",created_at AS "createdAt"`, [user, parentId, name]);
      return created;
    });
    if (!folder) throw new ApiError(404, 'PARENT_NOT_FOUND', 'Folder not found.');
    return json(folder, 201);
  } catch (error) { return failure(error); }
}

export async function GET(req: Request) {
  try {
    const user = await owner(req);
    const params = new URL(req.url).searchParams;
    const query = z.object({
      parentId: z.uuid().nullable(),
      cursor: z.uuid().nullable(),
    }).safeParse({ parentId: params.get('parentId'), cursor: params.get('cursor') });
    if (!query.success) throw new ApiError(400, 'INVALID_INPUT', 'Invalid parentId or cursor.');
    const { parentId, cursor } = query.data;
    const { rows } = await db.query(`
      SELECT id,name,parent_id AS "parentId",created_at AS "createdAt"
      FROM nodes WHERE user_id=$1 AND kind='FOLDER' AND state='ACTIVE'
        AND parent_id IS NOT DISTINCT FROM $2::uuid AND ($3::uuid IS NULL OR id>$3)
      ORDER BY id LIMIT 51`, [user, parentId, cursor]);
    return json({ folders: rows.slice(0, 50), nextCursor: rows.length > 50 ? rows[49].id : null });
  } catch (error) { return failure(error); }
}
