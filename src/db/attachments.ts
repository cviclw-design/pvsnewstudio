import { eq } from 'drizzle-orm';
import { db, isSqlConfigured } from './index.js';
import { indexAttachments } from './schema.js';
import type { IndexAttachment } from '../server/types.js';

export interface StoredAttachmentBinary {
  attachmentUid: string;
  indexId: number;
  originalName: string;
  mimeType: string;
  fileType: string;
  sizeBytes: number;
  buffer: Buffer;
  uploadedAt: string;
}

export interface PendingAttachmentUpload {
  meta: IndexAttachment;
  buffer: Buffer;
}

/**
 * Verifies file magic bytes match declared MIME type to block spoofed uploads.
 */
export function verifyAttachmentMagicBytes(buffer: Buffer, mimeType: string): boolean {
  if (!buffer || buffer.length < 4) return false;
  switch (mimeType) {
    case 'application/pdf':
      return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
    case 'image/png':
      return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
    case 'image/jpeg':
      return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    case 'image/gif':
      return buffer.subarray(0, 4).toString('ascii') === 'GIF8';
    case 'image/webp':
      return (
        buffer.length >= 12 &&
        buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buffer.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    default:
      return false;
  }
}

export async function saveIndexAttachmentsInDb(
  indexId: number,
  uploads: PendingAttachmentUpload[]
): Promise<void> {
  if (!isSqlConfigured() || uploads.length === 0) return;

  try {
    await db.transaction(async (tx) => {
      for (const item of uploads) {
        await tx
          .insert(indexAttachments)
          .values({
            attachmentUid: item.meta.id,
            indexId,
            originalName: item.meta.original_name,
            mimeType: item.meta.mime_type,
            fileType: item.meta.file_type,
            sizeBytes: item.meta.size,
            contentBase64: item.buffer.toString('base64'),
            uploadedAt: item.meta.uploaded_at,
          })
          .onConflictDoUpdate({
            target: indexAttachments.attachmentUid,
            set: {
              indexId,
              originalName: item.meta.original_name,
              mimeType: item.meta.mime_type,
              fileType: item.meta.file_type,
              sizeBytes: item.meta.size,
              contentBase64: item.buffer.toString('base64'),
              uploadedAt: item.meta.uploaded_at,
            },
          });
      }
    });
  } catch (error) {
    console.error('Failed to persist index attachments in PostgreSQL:', error);
    throw new Error('Failed to save uploaded proof documents.', { cause: error });
  }
}

export async function getAttachmentBinaryFromDb(
  attachmentUid: string
): Promise<StoredAttachmentBinary | null> {
  if (!isSqlConfigured() || !attachmentUid) return null;

  try {
    const rows = await db
      .select()
      .from(indexAttachments)
      .where(eq(indexAttachments.attachmentUid, attachmentUid))
      .limit(1);
    if (rows.length === 0) return null;
    const row = rows[0];
    return {
      attachmentUid: row.attachmentUid,
      indexId: row.indexId,
      originalName: row.originalName,
      mimeType: row.mimeType,
      fileType: row.fileType,
      sizeBytes: row.sizeBytes,
      buffer: Buffer.from(row.contentBase64, 'base64'),
      uploadedAt: row.uploadedAt,
    };
  } catch (error) {
    console.error('Failed to read index attachment from PostgreSQL:', error);
    throw new Error('Failed to load proof document.', { cause: error });
  }
}

export async function deleteAttachmentFromDb(attachmentUid: string): Promise<void> {
  if (!isSqlConfigured() || !attachmentUid) return;

  try {
    await db.delete(indexAttachments).where(eq(indexAttachments.attachmentUid, attachmentUid));
  } catch (error) {
    console.error('Failed to delete index attachment from PostgreSQL:', error);
    throw new Error('Failed to delete proof document.', { cause: error });
  }
}
