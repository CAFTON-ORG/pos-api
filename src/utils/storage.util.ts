import { DeleteObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  R2_ACCESS_KEY_ID,
  R2_BUCKET,
  R2_ENDPOINT,
  R2_PUBLIC_BASE_URL,
  R2_SECRET_ACCESS_KEY,
} from "../config";

let client: S3Client | null = null;

function s3(): S3Client {
  client ??= new S3Client({
    region: "auto", // R2 ignores regions, but the SDK wants one.
    endpoint: R2_ENDPOINT,
    credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
    // Keeps the bucket in the path, which every S3-compatible store accepts.
    forcePathStyle: true,
  });
  return client;
}

/**
 * The object store holding product images (Cloudflare R2). Static methods so
 * specs can swap them out, like RedisUtil.useConnection.
 */
export default class StorageUtil {
  static isConfigured(): boolean {
    return !!(R2_ENDPOINT && R2_ACCESS_KEY_ID && R2_SECRET_ACCESS_KEY && R2_BUCKET && R2_PUBLIC_BASE_URL);
  }

  /** Where browsers load the object from; null when no public URL is configured. */
  static publicUrl(key: string): string | null {
    return R2_PUBLIC_BASE_URL ? `${R2_PUBLIC_BASE_URL}/${key}` : null;
  }

  /**
   * A URL the browser can PUT exactly this file to. Content type and length
   * are part of the signature, so a different type or size is rejected.
   */
  static async presignPut(key: string, contentType: string, size: number, expiresInSeconds: number) {
    const command = new PutObjectCommand({
      Bucket: R2_BUCKET,
      Key: key,
      ContentType: contentType,
      ContentLength: size,
    });
    return getSignedUrl(s3(), command, {
      expiresIn: expiresInSeconds,
      signableHeaders: new Set(["content-type", "content-length"]),
    });
  }

  /** Whether the object exists, i.e. its upload finished. */
  static async exists(key: string): Promise<boolean> {
    try {
      await s3().send(new HeadObjectCommand({ Bucket: R2_BUCKET, Key: key }));
      return true;
    } catch (error) {
      const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      if (status === 404) return false;
      throw error;
    }
  }

  static async delete(key: string) {
    await s3().send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key: key }));
  }
}
