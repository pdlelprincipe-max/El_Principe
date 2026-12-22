import path from "node:path";
import { fileURLToPath } from "node:url";

const configuredUploadsDirectory = process.env.UPLOADS_DIR?.trim();

export const uploadsDirectory = configuredUploadsDirectory
  ? path.resolve(configuredUploadsDirectory)
  : fileURLToPath(new URL("../uploads/", import.meta.url));
