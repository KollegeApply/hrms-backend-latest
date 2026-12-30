const AWS = require("aws-sdk");
const dotenv = require("dotenv");
const mime = require("mime-types");
const fs = require("fs");
const path = require("path");
const { BlobServiceClient } = require("@azure/storage-blob");

dotenv.config();

// Local-disk provider for development (STORAGE_PROVIDER=local): writes under
// <backend>/uploads and returns the same relative path format as S3/Azure, so
// the read-side URL transform is identical. Served statically at /uploads.
const useLocal = process.env.STORAGE_PROVIDER === "local";
const LOCAL_UPLOAD_ROOT = path.join(__dirname, "..", "..", "uploads");

// Azure Blob is used only when STORAGE_PROVIDER=azure (set on Azure DEV); otherwise S3 as before
const useAzure = process.env.STORAGE_PROVIDER === "azure";
const azureContainer = useAzure
  ? BlobServiceClient.fromConnectionString(process.env.AZURE_BLOB_CONNECTION_STRING)
      .getContainerClient(process.env.AZURE_BLOB_CONTAINER)
  : null;

// AWS S3 CONFIG
const s3 = new AWS.S3({
  accessKeyId: process.env.AWS_ACCESS_KEY_ID,
  secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
  region: process.env.AWS_REGION,
});

async function uploadToAWS(fileBuffer, originalName, folderName = 'hrms-cif-documents/') {
  const cleanName = originalName.replace(/\s+/g, '_');
  const timestamp = Date.now();
  const fileName = `${folderName}/${timestamp}-${cleanName}`.replace(/\/+/g, '/');
  
  const contentType = mime.lookup(originalName) || 'application/octet-stream';

  if (useLocal) {
    const destPath = path.join(LOCAL_UPLOAD_ROOT, fileName);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, fileBuffer);
    return fileName.replace(/^\//, '');
  }

  if (useAzure) {
    // Returns the same relative path format as the S3 branch below
    await azureContainer.getBlockBlobClient(fileName).uploadData(fileBuffer, {
      blobHTTPHeaders: { blobContentType: contentType },
    });
    return fileName.replace(/^\//, '');
  }

  const params = {
    Bucket: process.env.AWS_S3_BUCKET_NAME,
    Key: fileName,
    Body: fileBuffer,
    ContentType: contentType,
  };

  const uploadResult = await s3.upload(params).promise();

  // If production → Replace S3 URL with CloudFront or custom domain
  // if (process.env.NODE_ENV === "production" && process.env.AWS_S3_BASE_URL) {
    const s3Url = uploadResult.Location;
    const bucketBase = `https://${process.env.AWS_S3_BUCKET_NAME}.s3.${process.env.AWS_REGION}.amazonaws.com/`;
    const relativePath = s3Url.replace(bucketBase, "");
    
    return `${relativePath.replace(/^\//, '')}`;
  // }
}

module.exports = { uploadToAWS };
