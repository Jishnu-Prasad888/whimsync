import { Client } from "minio";

export class StorageService {
  private client: Client;
  private bucket: string;

  constructor() {
    const bucket = process.env.MINIO_BUCKET;
    const endPoint = process.env.MINIO_ENDPOINT;
    const port = process.env.MINIO_PORT;
    const accessKey = process.env.MINIO_ACCESS_KEY;
    const secretKey = process.env.MINIO_SECRET_KEY;

    if (!bucket || !endPoint || !port || !accessKey || !secretKey) {
      throw new Error("Missing required MinIO environment variables");
    }

    this.bucket = bucket;
    this.client = new Client({
      endPoint,
      port: Number(port),
      useSSL: process.env.MINIO_USE_SSL === "true",
      accessKey,
      secretKey,
    });
  }

  /**
   * Uploads a raw ingestion file to MinIO / S3 and returns the object key
   * (`uploads/{orgId}/{workspaceId}/{ingestionId}/raw.{ext}`).
   */
  async uploadFile(
    buffer: Buffer | ArrayBuffer,
    originalName: string,
    scope: {
      orgId: string;
      workspaceId: string;
      ingestionId: string;
    },
  ): Promise<string> {
    const ext = originalName.split(".").pop() || "bin";
    const storageKey = `uploads/${scope.orgId}/${scope.workspaceId}/${scope.ingestionId}/raw.${ext}`;

    const fileBuffer = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);

    await this.client.putObject(this.bucket, storageKey, fileBuffer);

    return storageKey;
  }

  /**
   * Fetches an object from MinIO / S3 and returns its contents as a UTF-8 string.
   */
  async getObjectAsString(storageKey: string): Promise<string> {
    try {
      const dataStream = await this.client.getObject(this.bucket, storageKey);

      return new Promise((resolve, reject) => {
        let data = "";
        dataStream.on("data", (chunk: Buffer | string) => {
          data += chunk;
        });
        dataStream.on("end", () => {
          resolve(data);
        });
        dataStream.on("error", (err: Error) => {
          reject(err);
        });
      });
    } catch (error) {
      console.error(
        `[StorageService] Error fetching object ${storageKey}:`,
        error,
      );
      throw error;
    }
  }
}

export const storageService = new StorageService();
