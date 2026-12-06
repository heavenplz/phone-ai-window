package com.quanquan.phoneaiwindow;

import android.app.Activity;
import android.content.ClipData;
import android.content.ContentValues;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Matrix;
import android.media.ExifInterface;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.widget.Toast;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;

public class ImagePickerActivity extends Activity {
    public static final String EXTRA_MODE = "mode";
    public static final String MODE_GALLERY = "gallery";
    public static final String MODE_CAMERA = "camera";

    private static final int REQ_GALLERY = 2001;
    private static final int REQ_CAMERA = 2002;

    private Uri cameraOutputUri;
    private boolean launched = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (savedInstanceState != null) {
            launched = savedInstanceState.getBoolean("launched", false);
            String u = savedInstanceState.getString("cameraUri", "");
            if (!u.isEmpty()) cameraOutputUri = Uri.parse(u);
        }
        if (launched) return;
        launched = true;

        String mode = getIntent() != null ? getIntent().getStringExtra(EXTRA_MODE) : MODE_GALLERY;
        if (MODE_CAMERA.equals(mode)) {
            launchCamera();
        } else {
            launchGallery();
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        outState.putBoolean("launched", launched);
        if (cameraOutputUri != null) {
            outState.putString("cameraUri", cameraOutputUri.toString());
        }
    }

    private void launchGallery() {
        try {
            Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
            intent.setType("image/*");
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
            startActivityForResult(Intent.createChooser(intent, "选择图片"), REQ_GALLERY);
        } catch (Throwable t) {
            Toast.makeText(this, "无法打开相册: " + t.getMessage(), Toast.LENGTH_SHORT).show();
            finishAndDeliver(null);
        }
    }

    private void launchCamera() {
        try {
            Intent intent = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
            if (Build.VERSION.SDK_INT >= 29) {
                ContentValues values = new ContentValues();
                values.put(MediaStore.Images.Media.DISPLAY_NAME, "ai_" + System.currentTimeMillis() + ".jpg");
                values.put(MediaStore.Images.Media.MIME_TYPE, "image/jpeg");
                values.put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/PhoneAIWindow");
                cameraOutputUri = getContentResolver().insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
                if (cameraOutputUri != null) {
                    intent.putExtra(MediaStore.EXTRA_OUTPUT, cameraOutputUri);
                    intent.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                }
            }
            startActivityForResult(intent, REQ_CAMERA);
        } catch (Throwable t) {
            Toast.makeText(this, "无法打开相机: " + t.getMessage(), Toast.LENGTH_SHORT).show();
            finishAndDeliver(null);
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (resultCode != RESULT_OK) {
            if (requestCode == REQ_CAMERA && cameraOutputUri != null) {
                try { getContentResolver().delete(cameraOutputUri, null, null); } catch (Throwable ignored) {}
            }
            finishAndDeliver(null);
            return;
        }

        final List<Uri> uris = new ArrayList<>();
        Bitmap fallbackBmp = null;

        if (requestCode == REQ_GALLERY && data != null) {
            ClipData clip = data.getClipData();
            if (clip != null && clip.getItemCount() > 0) {
                int count = Math.min(clip.getItemCount(), 6);
                for (int i = 0; i < count; i++) {
                    Uri u = clip.getItemAt(i).getUri();
                    if (u != null) uris.add(u);
                }
            } else if (data.getData() != null) {
                uris.add(data.getData());
            }
        } else if (requestCode == REQ_CAMERA) {
            if (cameraOutputUri != null) {
                uris.add(cameraOutputUri);
            } else if (data != null && data.getExtras() != null) {
                Object extra = data.getExtras().get("data");
                if (extra instanceof Bitmap) fallbackBmp = (Bitmap) extra;
            }
        }

        final Bitmap finalFallback = fallbackBmp;
        new Thread(() -> {
            List<String> results = new ArrayList<>();
            for (Uri uri : uris) {
                String dataUrl = encodeUriToJpegDataUrl(uri);
                if (dataUrl != null) results.add(dataUrl);
            }
            if (results.isEmpty() && finalFallback != null) {
                String dataUrl = encodeBitmapToJpegDataUrl(finalFallback);
                if (dataUrl != null) results.add(dataUrl);
            }
            runOnUiThread(() -> finishAndDeliver(results));
        }).start();
    }

    private String encodeUriToJpegDataUrl(Uri uri) {
        try {
            BitmapFactory.Options bounds = new BitmapFactory.Options();
            bounds.inJustDecodeBounds = true;
            try (InputStream in = getContentResolver().openInputStream(uri)) {
                if (in == null) return null;
                BitmapFactory.decodeStream(in, null, bounds);
            }
            int maxDim = 1600;
            int sample = 1;
            int w = bounds.outWidth;
            int h = bounds.outHeight;
            while (w / sample > maxDim * 2 || h / sample > maxDim * 2) {
                sample *= 2;
            }

            BitmapFactory.Options opts = new BitmapFactory.Options();
            opts.inSampleSize = sample;
            Bitmap bmp;
            try (InputStream in = getContentResolver().openInputStream(uri)) {
                if (in == null) return null;
                bmp = BitmapFactory.decodeStream(in, null, opts);
            }
            if (bmp == null) return null;

            bmp = applyExifRotation(uri, bmp);
            bmp = scaleDownIfNeeded(bmp, maxDim);
            String out = encodeBitmapToJpegDataUrl(bmp);
            bmp.recycle();
            return out;
        } catch (Throwable t) {
            return null;
        }
    }

    private Bitmap applyExifRotation(Uri uri, Bitmap bmp) {
        try (InputStream in = getContentResolver().openInputStream(uri)) {
            if (in == null) return bmp;
            ExifInterface exif = new ExifInterface(in);
            int ori = exif.getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL);
            int deg = 0;
            if (ori == ExifInterface.ORIENTATION_ROTATE_90) deg = 90;
            else if (ori == ExifInterface.ORIENTATION_ROTATE_180) deg = 180;
            else if (ori == ExifInterface.ORIENTATION_ROTATE_270) deg = 270;
            if (deg == 0) return bmp;
            Matrix m = new Matrix();
            m.postRotate(deg);
            Bitmap rotated = Bitmap.createBitmap(bmp, 0, 0, bmp.getWidth(), bmp.getHeight(), m, true);
            if (rotated != bmp) bmp.recycle();
            return rotated;
        } catch (Throwable ignored) {
            return bmp;
        }
    }

    private Bitmap scaleDownIfNeeded(Bitmap bmp, int maxDim) {
        int w = bmp.getWidth();
        int h = bmp.getHeight();
        if (w <= maxDim && h <= maxDim) return bmp;
        float ratio = Math.min((float) maxDim / w, (float) maxDim / h);
        int nw = Math.max(1, Math.round(w * ratio));
        int nh = Math.max(1, Math.round(h * ratio));
        Bitmap scaled = Bitmap.createScaledBitmap(bmp, nw, nh, true);
        if (scaled != bmp) bmp.recycle();
        return scaled;
    }

    private String encodeBitmapToJpegDataUrl(Bitmap bmp) {
        try {
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            bmp.compress(Bitmap.CompressFormat.JPEG, 84, baos);
            String b64 = Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP);
            return "data:image/jpeg;base64," + b64;
        } catch (Throwable t) {
            return null;
        }
    }

    private void finishAndDeliver(List<String> dataUrls) {
        FloatingWindowService.deliverPickedImages(dataUrls);
        finish();
        overridePendingTransition(0, 0);
    }
}
