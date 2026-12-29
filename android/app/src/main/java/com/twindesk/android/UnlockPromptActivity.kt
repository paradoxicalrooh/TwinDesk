// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// Transparent activity that pops BiometricPrompt over any screen (when Display over other apps
// is granted, or when the user taps the unlock notification) and finishes immediately after.
package com.twindesk.android

import android.app.Activity
import android.os.Build
import android.os.Bundle

class UnlockPromptActivity : Activity() {
    private var asked = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= 27) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        }
        if (Core.get(this).unlock.pending == null) {
            finish()
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (!hasFocus || asked) return
        asked = true
        val core = Core.get(this)
        if (core.unlock.pending == null) {
            finish()
            return
        }
        core.unlock.prompt(this) {
            runOnUiThread { if (!isFinishing) finish() }
        }
    }
}
