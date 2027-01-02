package com.habitline.upgradefixture;

import android.app.Activity;
import android.appwidget.AppWidgetHost;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProviderInfo;
import android.content.ComponentName;
import android.content.Intent;
import android.os.Bundle;

public final class WidgetHostActivity extends Activity {
    private static final int HOST_ID = 10411;
    private static final int CONFIGURE = 1;
    private static final String HABITLINE = "com.habitline";
    private AppWidgetHost host;
    private int widgetId;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        host = new AppWidgetHost(this, HOST_ID);
        if (state != null) {
            widgetId = state.getInt(AppWidgetManager.EXTRA_APPWIDGET_ID);
            return;
        }
        AppWidgetManager widgets = AppWidgetManager.getInstance(this);
        int existing = getIntent().getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, 0);
        if (existing != 0) {
            // AppWidgetHost must be listening before createView() attaches the
            // provider's RemoteViews. Defer rendering until onStart().
            widgetId = existing;
            return;
        }
        boolean today = getIntent().getBooleanExtra("todayWidget", false);
        ComponentName provider = new ComponentName(HABITLINE, HABITLINE + ".widget."
                + (today ? "HabitWidgetProvider" : "SingleHabitWidget"));
        widgetId = host.allocateAppWidgetId();
        if (!widgets.bindAppWidgetIdIfAllowed(widgetId, provider)) {
            host.deleteAppWidgetId(widgetId);
            throw new IllegalStateException("Could not bind " + provider);
        }
        AppWidgetProviderInfo info = widgets.getAppWidgetInfo(widgetId);
        if (info == null || !provider.equals(info.provider) || info.configure == null) {
            throw new IllegalStateException("Missing widget configuration for " + provider);
        }
        Intent configure = new Intent(AppWidgetManager.ACTION_APPWIDGET_CONFIGURE)
                .setComponent(info.configure)
                .putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, widgetId);
        startActivityForResult(configure, CONFIGURE);
    }

    @Override
    protected void onStart() {
        super.onStart();
        host.startListening();
        if (getIntent().hasExtra(AppWidgetManager.EXTRA_APPWIDGET_ID)) {
            showWidget();
        }
    }

    @Override
    protected void onStop() {
        host.stopListening();
        super.onStop();
    }

    @Override
    protected void onSaveInstanceState(Bundle state) {
        state.putInt(AppWidgetManager.EXTRA_APPWIDGET_ID, widgetId);
        super.onSaveInstanceState(state);
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request != CONFIGURE || result != RESULT_OK || data == null
                || data.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, 0) != widgetId) {
            throw new IllegalStateException("Widget configuration did not save the allocated ID");
        }
        showWidget();
    }

    private void showWidget() {
        AppWidgetProviderInfo info = AppWidgetManager.getInstance(this).getAppWidgetInfo(widgetId);
        if (info == null || !HABITLINE.equals(info.provider.getPackageName())) {
            throw new IllegalStateException("Habitline widget binding " + widgetId + " is missing");
        }
        setContentView(host.createView(this, widgetId, info));
    }
}
