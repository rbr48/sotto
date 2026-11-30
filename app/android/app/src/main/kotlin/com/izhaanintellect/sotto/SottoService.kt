package com.izhaanintellect.sotto

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * "Ring even when Sotto is closed": a foreground service that keeps the app
 * process, and with it the Flutter engine and its relay connection, alive
 * after the window is closed, so calls and knocking guests still ring.
 * It shows a quiet, permanent notification, as Android requires, and wakes
 * briefly via [AlarmManager] and [ConnectivityManager] so Android Doze does
 * not let the relay socket go silently stale.
 */
class SottoService : Service() {
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        registerNetworkCallback()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        ServiceCompat.startForeground(
            this,
            NOTIFICATION_ID,
            notification(),
            if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0,
        )
        // After a reboot or after Android stopped the process, this starts
        // the app (headless) so it connects to the relay again.
        SottoEngine.get(this)
        if (intent?.action == ACTION_KEEPALIVE) {
            triggerKeepalive()
        }
        scheduleNextKeepalive()
        return START_STICKY
    }

    override fun onDestroy() {
        cancelKeepalive()
        unregisterNetworkCallback()
        super.onDestroy()
    }

    private fun triggerKeepalive() {
        // Skip acquiring a wake lock when offline so Play Console Android
        // Vitals never flags excessive background wake-lock time.
        if (!hasInternet()) return
        val pm = getSystemService(PowerManager::class.java)
        val lock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "sotto:keepalive").apply {
            setReferenceCounted(false)
            acquire(KEEPALIVE_WAKELOCK_MS)
        }
        Bridge.checkConnection {
            if (lock.isHeld) lock.release()
        }
    }

    private fun hasInternet(): Boolean {
        val cm = getSystemService(ConnectivityManager::class.java)
        val caps = cm.getNetworkCapabilities(cm.activeNetwork) ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
    }

    private fun scheduleNextKeepalive() {
        val alarm = getSystemService(AlarmManager::class.java)
        val triggerAt = SystemClock.elapsedRealtime() + KEEPALIVE_INTERVAL_MS
        alarm.setAndAllowWhileIdle(
            AlarmManager.ELAPSED_REALTIME_WAKEUP,
            triggerAt,
            keepalivePendingIntent(),
        )
    }

    private fun cancelKeepalive() {
        getSystemService(AlarmManager::class.java).cancel(keepalivePendingIntent())
    }

    private fun keepalivePendingIntent(): PendingIntent {
        val intent = Intent(this, SottoService::class.java).setAction(ACTION_KEEPALIVE)
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        return if (Build.VERSION.SDK_INT >= 26) {
            PendingIntent.getForegroundService(this, KEEPALIVE_REQ_CODE, intent, flags)
        } else {
            PendingIntent.getService(this, KEEPALIVE_REQ_CODE, intent, flags)
        }
    }

    private fun registerNetworkCallback() {
        val cm = getSystemService(ConnectivityManager::class.java)
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) = triggerKeepalive()
        }
        networkCallback = callback
        try {
            cm.registerDefaultNetworkCallback(callback)
        } catch (e: Exception) {
            networkCallback = null
            Log.w("Sotto", "Network callback not registered: $e")
        }
    }

    private fun unregisterNetworkCallback() {
        val callback = networkCallback ?: return
        networkCallback = null
        runCatching { getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(callback) }
    }

    private fun notification(): Notification {
        val manager = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= 26) {
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL, "Ready for calls", NotificationManager.IMPORTANCE_MIN).apply {
                    description = "Keeps Sotto connected so calls ring while the app is closed"
                    setShowBadge(false)
                },
            )
        }
        return NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_sotto)
            .setContentTitle("Sotto is ready for calls")
            .setContentText("Calls, messages and waiting guests reach you even when the app is closed.")
            .setContentIntent(CallNotifications.openApp(this))
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .build()
    }

    companion object {
        private const val CHANNEL = "background"
        private const val NOTIFICATION_ID = 1
        private const val ACTION_KEEPALIVE = "com.izhaanintellect.sotto.KEEPALIVE"
        private const val KEEPALIVE_REQ_CODE = 101
        private const val KEEPALIVE_INTERVAL_MS = 55_000L
        private const val KEEPALIVE_WAKELOCK_MS = 10_000L

        fun start(context: Context) {
            try {
                ContextCompat.startForegroundService(context, Intent(context, SottoService::class.java))
            } catch (e: Exception) {
                // Android 12+ refuses to start it from the background; it
                // starts the next time the app is opened.
                Log.w("Sotto", "Background service not started: $e")
            }
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, SottoService::class.java))
        }
    }
}
