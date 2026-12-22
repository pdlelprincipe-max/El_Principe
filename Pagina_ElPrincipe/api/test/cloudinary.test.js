import test from "node:test";
import assert from "node:assert/strict";
import { v2 as cloudinary } from "cloudinary";
import { isCloudinaryConfigured, uploadProductImage } from "../src/cloudinary.js";

const cloudinaryEnvKeys = ["CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"];

function saveCloudinaryEnvironment() {
  return Object.fromEntries(cloudinaryEnvKeys.map((key) => [key, process.env[key]]));
}

function restoreCloudinaryEnvironment(previous) {
  for (const key of cloudinaryEnvKeys) {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  }
}

test("Cloudinary image uploads require server credentials", async () => {
  const previous = saveCloudinaryEnvironment();
  for (const key of cloudinaryEnvKeys) delete process.env[key];
  try {
    assert.equal(isCloudinaryConfigured(), false);
    await assert.rejects(uploadProductImage(Buffer.from("image")), /Configura CLOUDINARY_/);
  } finally {
    restoreCloudinaryEnvironment(previous);
  }
});

test("Cloudinary image uploads return the secure URL and asset ID", async () => {
  const previousEnvironment = saveCloudinaryEnvironment();
  const previousUploadStream = cloudinary.uploader.upload_stream;
  process.env.CLOUDINARY_CLOUD_NAME = "test-cloud";
  process.env.CLOUDINARY_API_KEY = "test-key";
  process.env.CLOUDINARY_API_SECRET = "test-secret";
  cloudinary.uploader.upload_stream = (options, callback) => ({
    end(buffer) {
      assert.deepEqual(buffer, Buffer.from("image"));
      assert.equal(options.resource_type, "image");
      assert.equal(options.folder, "el-principe/products");
      callback(null, { secure_url: "https://res.cloudinary.com/test/image/upload/item.jpg", public_id: "el-principe/products/item" });
    },
  });

  try {
    assert.equal(isCloudinaryConfigured(), true);
    assert.deepEqual(await uploadProductImage(Buffer.from("image")), {
      secureUrl: "https://res.cloudinary.com/test/image/upload/item.jpg",
      publicId: "el-principe/products/item",
    });
  } finally {
    cloudinary.uploader.upload_stream = previousUploadStream;
    restoreCloudinaryEnvironment(previousEnvironment);
  }
});
