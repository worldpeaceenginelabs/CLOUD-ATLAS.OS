package org.cloudatlasos;

import android.annotation.SuppressLint;
import android.app.ActivityManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.drawable.Icon;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Bundle;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

/**
 * Keeps the process until "Exit" is tapped in the notification, and the CPU and the position source awake while
 * Page.awake.
 */
public class KeepService extends Service implements LocationListener {
    private static final String EXIT = "org.cloudatlasos.EXIT";
    /** Sent to MainActivity by the "Diagnose" button of the notification. */
    static final String DIAGNOSE = "org.cloudatlasos.DIAGNOSE";

    /** The service while it exists, null otherwise. */
    private static KeepService service;

    private PowerManager.WakeLock wakeLock;

    /** "LIVE update" with the phone's notification tone. The page vibrates by itself. */
    static void alert(Context context) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        NotificationChannel channel =
            new NotificationChannel("alert", "LIVE updates", NotificationManager.IMPORTANCE_HIGH);
        channel.enableVibration(false);
        manager.createNotificationChannel(channel);
        PendingIntent open = PendingIntent.getActivity(context, 0,
            new Intent(context, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        // The same id each time: the notification is replaced and sounds again.
        manager.notify(2, new Notification.Builder(context, "alert")
            .setSmallIcon(R.drawable.ic_status)
            .setContentTitle("Cloud Atlas OS")
            .setContentText("LIVE update")
            .setContentIntent(open)
            .setAutoCancel(true)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .build());
    }

    @Override
    public void onCreate() {
        super.onCreate();
        wakeLock = getSystemService(PowerManager.class)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "caos:keep");
        service = this;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && EXIT.equals(intent.getAction())) {
            Page.endDeadline();
            Page.destroy();
            getSystemService(ActivityManager.class).getAppTasks()
                .forEach(ActivityManager.AppTask::finishAndRemoveTask);
            stopSelf();
            return START_NOT_STICKY;
        }

        NotificationManager manager = getSystemService(NotificationManager.class);
        manager.createNotificationChannel(
            new NotificationChannel("keep", "Running", NotificationManager.IMPORTANCE_LOW));
        PendingIntent open = PendingIntent.getActivity(this, 0,
            new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        PendingIntent exit = PendingIntent.getService(this, 1,
            new Intent(this, KeepService.class).setAction(EXIT), PendingIntent.FLAG_IMMUTABLE);
        PendingIntent diagnose = PendingIntent.getActivity(this, 2,
            new Intent(this, MainActivity.class).setAction(DIAGNOSE), PendingIntent.FLAG_IMMUTABLE);
        Notification notification = new Notification.Builder(this, "keep")
            .setSmallIcon(R.drawable.ic_status)
            .setContentTitle("Cloud Atlas OS is running")
            .setContentIntent(open)
            .addAction(new Notification.Action.Builder(
                Icon.createWithResource(this, R.drawable.ic_status), "Exit", exit).build())
            .addAction(new Notification.Action.Builder(
                Icon.createWithResource(this, R.drawable.ic_status), "Diagnose", diagnose).build())
            .setOngoing(true)
            .build();
        startForeground(1, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);

        follow();
        return START_NOT_STICKY;
    }

    /** Takes or gives up the wake lock and the position source, as Page.awake says. */
    @SuppressLint({"MissingPermission", "WakelockTimeout"})
    static void follow() {
        if (service == null || service.wakeLock.isHeld() == Page.awake) return;
        LocationManager locations = service.getSystemService(LocationManager.class);
        if (!Page.awake) {
            locations.removeUpdates(service);
            service.wakeLock.release();
            return;
        }
        service.wakeLock.acquire();
        for (String provider : new String[] {LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER}) {
            if (locations.getAllProviders().contains(provider)) {
                locations.requestLocationUpdates(provider, 5_000, 0, service, Looper.getMainLooper());
            }
        }
    }

    /** The page reads the position itself; this request only keeps the position source running. */
    @Override
    public void onLocationChanged(Location location) {}

    // Abstract before Android 11.
    @Override
    public void onStatusChanged(String provider, int status, Bundle extras) {}

    @Override
    public void onProviderEnabled(String provider) {}

    @Override
    public void onProviderDisabled(String provider) {}

    @Override
    public void onDestroy() {
        getSystemService(LocationManager.class).removeUpdates(this);
        if (wakeLock.isHeld()) wakeLock.release();
        service = null;
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
