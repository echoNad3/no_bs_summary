package dev.echonad3.nobssummary;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import android.content.Context;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.junit.Test;
import org.junit.runner.RunWith;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;

@RunWith(AndroidJUnit4.class)
public class AppUpdaterTest {
    private final Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();

    @Test
    public void installedBuildCanBeReinstalled() {
        assertTrue(AppUpdaterPlugin.isValidUpdate(app, new File(app.getApplicationInfo().sourceDir)));
    }

    @Test
    public void rejectsAnotherPackageSignedByTheSameKey() {
        Context tests = InstrumentationRegistry.getInstrumentation().getContext();
        assertFalse(AppUpdaterPlugin.isValidUpdate(app, new File(tests.getApplicationInfo().sourceDir)));
    }

    @Test
    public void rejectsEmptyAndTruncatedFiles() throws IOException {
        File file = File.createTempFile("incomplete", ".apk", app.getCacheDir());
        try {
            assertFalse(AppUpdaterPlugin.isValidUpdate(app, file));
            try (FileOutputStream stream = new FileOutputStream(file)) {
                stream.write(new byte[]{80, 75, 3, 4});
            }
            assertFalse(AppUpdaterPlugin.isValidUpdate(app, file));
        } finally {
            file.delete();
        }
    }
}
