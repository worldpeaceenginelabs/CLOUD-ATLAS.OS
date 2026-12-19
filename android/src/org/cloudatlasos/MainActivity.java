package org.cloudatlasos;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.WebView;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;

/** Asks for the permissions, brings the newest web app onto the device and shows it. */
public class MainActivity extends Activity {
    private FrameLayout root;
    /** Shown instead of the page while an update loads, or when there is nothing to show yet. */
    private LinearLayout notice;
    private TextView noticeText;
    private ProgressBar noticeBar;
    /** The diagnosis list over everything, see showDiagnosis. */
    private LinearLayout diagnosis;
    private TextView diagnosisTitle;
    private TextView diagnosisText;
    private Button diagnosisClose;
    private boolean diagnosisClosable;
    private WebView page;
    private boolean started;
    private boolean checking;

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
        receive(getIntent());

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
        started = true;
        update();
    }

    /** A link that was tapped outside (App Links) waits for the page to take it. */
    private void receive(Intent intent) {
        if (Intent.ACTION_VIEW.equals(intent.getAction()) && intent.getData() != null
                && (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) == 0) {
            Page.link = intent.getData().getPath();
            Updater.note(this, "link received: " + Page.link);
        }
        if (KeepService.DIAGNOSE.equals(intent.getAction())) showDiagnosis("Diagnosis", true);
        setIntent(new Intent(this, MainActivity.class));
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        receive(intent);
        Page.wake();
    }

    /** At every start and every return to the screen, except while a LIVE ride runs. */
    private void update() {
        if (checking) return;
        checking = true;
        Handler ui = new Handler(Looper.getMainLooper());
        if (Page.live) Updater.note(this, "update skipped: a LIVE ride is running");
        new Thread(() -> {
            boolean installed = !Page.live && Updater.refresh(this, percent ->
                ui.post(() -> showNotice("Updating Cloud Atlas OS… " + percent + " %", percent)));
            ui.post(() -> {
                checking = false;
                if (isDestroyed()) return;
                if (Updater.current(this) == null) {
                    showDiagnosis("Cloud Atlas OS needs an internet connection the first time you open it.", false);
                    return;
                }
                if (notice != null && notice.getParent() != null) root.removeView(notice);
                if (diagnosis != null && !diagnosisClosable) root.removeView(diagnosis);
                showPage(installed);
            });
        }).start();
    }

    private void showNotice(String text, int percent) {
        if (notice == null) {
            notice = new LinearLayout(this);
            notice.setOrientation(LinearLayout.VERTICAL);
            notice.setGravity(Gravity.CENTER);
            notice.setBackgroundColor(Color.BLACK);
            int pad = (int) (32 * getResources().getDisplayMetrics().density);
            notice.setPadding(pad, pad, pad, pad);
            noticeText = new TextView(this);
            noticeText.setTextColor(Color.WHITE);
            noticeText.setTextSize(16);
            noticeText.setGravity(Gravity.CENTER);
            noticeBar = new ProgressBar(this, null, android.R.style.Widget_ProgressBar_Horizontal);
            noticeBar.setMax(100);
            notice.addView(noticeText);
            notice.addView(noticeBar, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT));
        }
        noticeText.setText(text);
        noticeBar.setVisibility(percent < 0 ? android.view.View.GONE : android.view.View.VISIBLE);
        noticeBar.setProgress(Math.max(percent, 0));
        if (notice.getParent() == null) root.addView(notice);
    }

    /**
     * The diagnosis list with a button that copies it. `closable`: it was asked for and can be closed again;
     * if not, it takes the place of the page that cannot be shown yet.
     */
    private void showDiagnosis(String title, boolean closable) {
        if (diagnosis == null) {
            diagnosis = new LinearLayout(this);
            diagnosis.setOrientation(LinearLayout.VERTICAL);
            diagnosis.setBackgroundColor(Color.BLACK);
            int pad = (int) (16 * getResources().getDisplayMetrics().density);
            diagnosis.setPadding(pad, pad, pad, pad);
            diagnosisTitle = new TextView(this);
            diagnosisTitle.setTextColor(Color.WHITE);
            diagnosisTitle.setTextSize(16);
            diagnosisText = new TextView(this);
            diagnosisText.setTextColor(Color.LTGRAY);
            diagnosisText.setTextSize(11);
            diagnosisText.setTypeface(Typeface.MONOSPACE);
            diagnosisText.setTextIsSelectable(true);
            ScrollView scroll = new ScrollView(this);
            scroll.addView(diagnosisText);
            Button copy = new Button(this);
            copy.setText("Copy");
            copy.setOnClickListener(v -> getSystemService(ClipboardManager.class)
                .setPrimaryClip(ClipData.newPlainText("Cloud Atlas OS", diagnosisText.getText())));
            diagnosisClose = new Button(this);
            diagnosisClose.setText("Close");
            diagnosisClose.setOnClickListener(v -> root.removeView(diagnosis));
            LinearLayout buttons = new LinearLayout(this);
            buttons.addView(copy);
            buttons.addView(diagnosisClose);
            diagnosis.addView(diagnosisTitle);
            diagnosis.addView(scroll, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
            diagnosis.addView(buttons);
        }
        diagnosisTitle.setText(title);
        diagnosisText.setText(Updater.report(this));
        diagnosisClosable = closable;
        diagnosisClose.setVisibility(closable ? android.view.View.VISIBLE : android.view.View.GONE);
        if (diagnosis.getParent() == null) root.addView(diagnosis);
    }

    /** `reload`: a new version was installed, so the page starts again from the files that are there now. */
    private void showPage(boolean reload) {
        page = Page.get(this);
        boolean first = page.getUrl() == null;
        if (page.getParent() != null && page.getParent() != root) ((ViewGroup) page.getParent()).removeView(page);
        if (page.getParent() == null) root.addView(page, 0);
        if (first || reload) Page.load();
    }

    @Override
    protected void onResume() {
        super.onResume();
        Page.hidden = false;
        Page.wake();
        if (started) update();
    }

    @Override
    protected void onStop() {
        Page.hidden = true;
        super.onStop();
    }

    @Override
    public void onBackPressed() {
        // Back must not destroy the page: go back inside it, else just leave the screen.
        if (diagnosis != null && diagnosis.getParent() != null && diagnosisClosable) root.removeView(diagnosis);
        else if (page != null && page.canGoBack()) page.goBack();
        else moveTaskToBack(true);
    }

    @Override
    protected void onDestroy() {
        if (page != null) {
            root.removeAllViews();
            Page.detach(getApplicationContext());
        }
        super.onDestroy();
    }
}
