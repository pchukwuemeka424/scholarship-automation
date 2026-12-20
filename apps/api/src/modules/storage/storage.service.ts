import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Global, Injectable, Module, ServiceUnavailableException } from '@nestjs/common';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { env } from '../../config/env';
import { decryptBuffer, encryptBuffer, signToken, verifyToken } from '../../common/crypto';

export interface StoredObject {
  key: string;
  driver: 'local' | 'r2';
}

/**
 * Private object storage. Every object is AES-256-GCM encrypted by the application
 * before it leaves the process, so the bucket never holds plaintext CVs.
 */
@Injectable()
export class StorageService {
  private s3?: S3Client;

  get driver(): 'local' | 'r2' {
    return env().STORAGE_DRIVER;
  }

  private client(): S3Client {
    const e = env();
    if (!e.R2_ACCOUNT_ID || !e.R2_ACCESS_KEY_ID || !e.R2_SECRET_ACCESS_KEY || !e.R2_BUCKET) {
      throw new ServiceUnavailableException(
        'Cloudflare R2 storage is selected but R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY or R2_BUCKET is missing',
      );
    }
    this.s3 ??= new S3Client({
      region: 'auto',
      endpoint: `https://${e.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId: e.R2_ACCESS_KEY_ID, secretAccessKey: e.R2_SECRET_ACCESS_KEY },
    });
    return this.s3;
  }

  private localPath(key: string): string {
    const root = resolve(env().STORAGE_LOCAL_DIR);
    const full = resolve(join(root, key));
    if (!full.startsWith(root + '/')) throw new Error('Invalid storage key');
    return full;
  }

  async put(key: string, data: Buffer, contentType: string): Promise<StoredObject> {
    const body = encryptBuffer(data);
    if (this.driver === 'r2') {
      await this.client().send(
        new PutObjectCommand({
          Bucket: env().R2_BUCKET,
          Key: key,
          Body: body,
          ContentType: 'application/octet-stream',
          Metadata: { 'original-content-type': contentType, encryption: 'aes-256-gcm-app' },
        }),
      );
    } else {
      const path = this.localPath(key);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, body, { mode: 0o600 });
    }
    return { key, driver: this.driver };
  }

  async get(key: string, driver: 'local' | 'r2' = this.driver): Promise<Buffer> {
    if (driver === 'r2') {
      const res = await this.client().send(new GetObjectCommand({ Bucket: env().R2_BUCKET, Key: key }));
      const bytes = await res.Body!.transformToByteArray();
      return decryptBuffer(Buffer.from(bytes));
    }
    return decryptBuffer(await readFile(this.localPath(key)));
  }

  async delete(key: string, driver: 'local' | 'r2' = this.driver): Promise<void> {
    if (driver === 'r2') {
      await this.client().send(new DeleteObjectCommand({ Bucket: env().R2_BUCKET, Key: key }));
    } else {
      await rm(this.localPath(key), { force: true });
    }
  }

  /** Short-lived signed download token bound to a user and object key. */
  createDownloadToken(userId: string, key: string, ttlSeconds = 300): string {
    return signToken({ purpose: 'download', uid: userId, key }, ttlSeconds);
  }

  verifyDownloadToken(token: string, userId: string): string | null {
    const payload = verifyToken<{ purpose: string; uid: string; key: string }>(token);
    if (!payload || payload.purpose !== 'download' || payload.uid !== userId) return null;
    return payload.key;
  }
}

@Global()
@Module({ providers: [StorageService], exports: [StorageService] })
export class StorageModule {}
