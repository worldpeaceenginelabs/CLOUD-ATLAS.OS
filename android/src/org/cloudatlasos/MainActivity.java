package org.cloudatlasos;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.WebView;
import android.widget.FrameLayout;

/** Asks for the permissions and shows the page. */
public class MainActivity extends Activity {
    private FrameLayout root;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        // Keep clear of the navigation bar, the keyboard and the camera cutout.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            // From here on the insets below are the only thing that makes room.
            getWindow().setDecorFitsSystemWindows(false);
            root.setOnApplyWindowInsetsListener((view, insets) -> {
                android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars()
                    | WindowInsets.Type.ime() | WindowInsets.Type.displayCutout());
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return WindowInsets.CONSUMED;
            });
        } else {
            root.setFitsSystemWindows(true);
        }
        setContentView(root);

        if (granted()) {
            start();
        } else {
            String[] wanted = Build.VERSION.SDK_INT >= 33
                ? new String[] {Manifest.permission.ACCESS_FINE_LOCATION,
                    Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.POST_NOTIFICATIONS}
                : new String[] {Manifest.permission.ACCESS_FINE_LOCATION,
                    Manifest.permission.ACCESS_COARSE_LOCATION};
            requestPermissions(wanted, 1);
        }
    }

    /** No status bar; a swipe from the top shows it for a moment. Android 10 keeps it. */
    @Override
    public void onWindowFocusChanged(boolean focused) {
        super.onWindowFocusChanged(focused);
        if (!focused || Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return;
        WindowInsetsController bars = getWindow().getInsetsController();
        bars.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        bars.hide(WindowInsets.Type.statusBars());
    }

    private boolean granted() {
        return checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        if (granted()) {
            start();
        } else {
            new AlertDialog.Builder(this)
                .setMessage("Precise location is needed. Allow it in the app settings and open the app again.")
                .setPositiveButton("OK", (dialog, which) -> finish())
                .setCancelable(false)
                .show();
        }
    }

    private void start() {
        startForegroundService(new Intent(this, KeepService.class));
        WebView page = Page.get(this);
        if (page.getParent() != null) ((ViewGroup) page.getParent()).removeView(page);
        root.addView(page);
    }

    @Override
    protected void onResume() {
        super.onResume();
        Page.hidden = false;
        Page.wake();
    }

    @Override
    protected void onStop() {
        Page.hidden = true;
        super.onStop();
    }

    @Override
    public void onBackPressed() {
        // Back must not destroy the page: go back inside it, else just leave the screen.
        WebView current = root.getChildCount() > 0 ? (WebView) root.getChildAt(0) : null;
        if (current != null && current.canGoBack()) current.goBack();
        else moveTaskToBack(true);
    }

    @Override
    protected void onDestroy() {
        if (root.getChildCount() > 0) {
            root.removeAllViews();
            Page.detach(getApplicationContext());
        }
        super.onDestroy();
    }
}
