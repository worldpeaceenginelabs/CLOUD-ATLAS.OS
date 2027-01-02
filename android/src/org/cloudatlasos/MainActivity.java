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
import android.text.InputType;
import android.view.Gravity;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.inputmethod.InputMethodManager;
import android.webkit.WebView;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;

/** Asks for the permissions, brings the newest web app onto the device and shows it. */
public class MainActivity extends Activity implements Page.Screen {
    private static final String CHECKING = "Checking for a newer version…";
    static final String STARTING = "Starting Cloud Atlas OS…";
    private static final String KEPT = "The new version could not be downloaded. Starting the version you already have…";
    static final String WENT_BACK =
        "The new version did not start. Going back to the previous version, which is still on this device…";
    private static final String NOT_STARTED = "The downloaded version did not start, and there is no earlier one on "
        + "this device. Just open the app again later. It then updates itself if there is a newer version, and tries "
        + "again. Below is the diagnosis log of the app.";
    private static final String BUSY = "The app is just checking for a newer version. Tap again in a moment.";
    private static final String RIDING = "A LIVE ride is running. Switch the version after the ride.";

    private FrameLayout root;
    /** Over the page while it is not running yet, and while an update loads. */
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
        Page.screen = this;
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
        update(null);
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

    /**
     * At every start and every return to the screen, except while a LIVE ride runs. `chosen` comes from the
     * diagnosis list (Updater.LATEST or the link to a ZIP file), else it is null.
     */
    private void update(String chosen) {
        if (chosen != null && (checking || Page.live)) {
            diagnosisTitle.setText(checking ? BUSY : RIDING);
            return;
        }
        if (checking) return;
        checking = true;
        Handler ui = new Handler(Looper.getMainLooper());
        String name = Updater.LATEST.equals(chosen) ? "latest release" : "version from the link";
        if (chosen != null) {
            root.removeView(diagnosis);
            showNotice("Loading the " + name + "…", -1);
        } else if (!Page.running) {
            // A running app is not covered while the search goes on.
            showNotice(CHECKING, -1);
        }
        if (Page.live) Updater.note(this, "update skipped: a LIVE ride is running");
        new Thread(() -> {
            Updater.Result result = Page.live ? Updater.Result.NONE : Updater.refresh(this, chosen, percent ->
                ui.post(() -> showNotice("Updating Cloud Atlas OS… " + percent + " %", percent)));
            ui.post(() -> {
                checking = false;
                if (isDestroyed()) return;
                if (chosen != null && result != Updater.Result.INSTALLED) {
                    hideNotice();
                    showDiagnosis(result == Updater.Result.FAILED
                        ? "The " + name + " could not be loaded. Nothing has changed. The log below says why."
                        : Updater.LATEST.equals(chosen)
                        ? "The latest release is already the version on this device."
                        : "The version from the link is not newer than the one on this device. Nothing has changed.",
                        diagnosisClosable);
                    return;
                }
                if (Updater.current(this) == null) {
                    hideNotice();
                    showDiagnosis("Cloud Atlas OS needs an internet connection the first time you open it.", false);
                    return;
                }
                String message = result == Updater.Result.FAILED ? KEPT : STARTING;
                if (Page.running) hideNotice();
                else showNotice(message, -1);
                showPage(result == Updater.Result.INSTALLED || Page.failed, message);
            });
        }).start();
    }

    @Override
    public void starting(String message) {
        showNotice(message, -1);
    }

    @Override
    public void running() {
        hideNotice();
        if (diagnosis != null && !diagnosisClosable) root.removeView(diagnosis);
    }

    @Override
    public void notStarted() {
        hideNotice();
        showDiagnosis(NOT_STARTED, false);
    }

    private void hideNotice() {
        if (notice != null) root.removeView(notice);
    }

    private void showNotice(String text, int percent) {
        if (notice == null) {
            notice = new LinearLayout(this);
            notice.setOrientation(LinearLayout.VERTICAL);
            notice.setGravity(Gravity.CENTER);
            notice.setBackgroundColor(Color.BLACK);
            // Taps must not reach the page underneath.
            notice.setClickable(true);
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
        // Without a percentage the bar just moves.
        noticeBar.setIndeterminate(percent < 0);
        if (percent >= 0) noticeBar.setProgress(percent);
        if (diagnosis != null && !diagnosisClosable) root.removeView(diagnosis);
        if (notice.getParent() == null) root.addView(notice);
        // A diagnosis list that was asked for stays on top.
        if (diagnosis != null && diagnosis.getParent() != null) diagnosis.bringToFront();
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
            EditText link = new EditText(this);
            link.setHint("Link to the ZIP file");
            link.setTextColor(Color.WHITE);
            link.setHintTextColor(Color.GRAY);
            link.setTextSize(14);
            link.setSingleLine();
            link.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
            Button load = new Button(this);
            load.setText("Load");
            load.setOnClickListener(v -> {
                getSystemService(InputMethodManager.class).hideSoftInputFromWindow(root.getWindowToken(), 0);
                update(link.getText().toString().trim());
            });
            LinearLayout loading = new LinearLayout(this);
            loading.addView(link, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
            loading.addView(load);
            Button latest = new Button(this);
            latest.setText("Latest");
            latest.setOnClickListener(v -> update(Updater.LATEST));
            LinearLayout buttons = new LinearLayout(this);
            buttons.addView(copy);
            buttons.addView(latest);
            buttons.addView(diagnosisClose);
            diagnosis.addView(diagnosisTitle);
            diagnosis.addView(scroll, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
            diagnosis.addView(loading);
            diagnosis.addView(buttons);
        }
        diagnosisTitle.setText(title);
        diagnosisText.setText(Updater.report(this));
        diagnosisClosable = closable;
        diagnosisClose.setVisibility(closable ? android.view.View.VISIBLE : android.view.View.GONE);
        if (diagnosis.getParent() == null) root.addView(diagnosis);
        diagnosis.bringToFront();
    }

    /** `reload`: the page starts again from the files that are there now. */
    private void showPage(boolean reload, String message) {
        page = Page.get(this);
        boolean first = page.getUrl() == null;
        if (page.getParent() != null && page.getParent() != root) ((ViewGroup) page.getParent()).removeView(page);
        if (page.getParent() == null) root.addView(page, 0);
        if (first || reload) Page.load(message);
    }

    @Override
    protected void onResume() {
        super.onResume();
        Page.hidden = false;
        if (Page.awake) Page.wake();
        if (started) update(null);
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
        if (Page.screen == this) Page.screen = null;
        if (page != null) {
            root.removeAllViews();
            Page.detach(getApplicationContext());
        }
        super.onDestroy();
    }
}
