import { randomUUID } from "node:crypto";
import { v2 as cloudinary } from "cloudinary";

function cloudinaryConfiguration() {
  const config = {
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME?.trim(),
    api_key: process.env.CLOUDINARY_API_KEY?.trim(),
    api_secret: process.env.CLOUDINARY_API_SECRET?.trim(),
    secure: true,
  };
  if (!config.cloud_name || !config.api_key || !config.api_secret) return null;
  return config;
}

function configuredCloudinary() {
  const config = cloudinaryConfiguration();
  if (!config) throw new Error("Configura CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY y CLOUDINARY_API_SECRET.");
  cloudinary.config(config);
  return cloudinary;
}

export function isCloudinaryConfigured() {
  return cloudinaryConfiguration() !== null;
}

export async function uploadProductImage(buffer) {
  const client = configuredCloudinary();
  return new Promise((resolve, reject) => {
    const stream = client.uploader.upload_stream({
      resource_type: "image",
      folder: "el-principe/products",
      public_id: randomUUID(),
      overwrite: false,
    }, (error, result) => {
      if (error) return reject(error);
      if (!result?.secure_url || !result.public_id) {
        return reject(new Error("Cloudinary no devolvió la URL segura de la imagen."));
      }
      return resolve({ secureUrl: result.secure_url, publicId: result.public_id });
    });
    stream.end(buffer);
  });
}

export async function deleteProductImage(publicId) {
  const client = configuredCloudinary();
  const result = await client.uploader.destroy(publicId, { resource_type: "image", invalidate: true });
  if (!["ok", "not found"].includes(result.result)) {
    throw new Error(`Cloudinary no pudo eliminar la imagen: ${result.result}.`);
  }
}
