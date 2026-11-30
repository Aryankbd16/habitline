package com.habitline.pairing

import android.Manifest
import android.content.pm.PackageManager
import android.os.Bundle
import android.text.InputType
import android.view.View
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.isVisible
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.google.android.material.button.MaterialButton
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.textfield.TextInputEditText
import com.google.android.material.textfield.TextInputLayout
import com.habitline.R
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import kotlinx.coroutines.launch

class PairingActivity : AppCompatActivity() {
    private lateinit var model: PairingModel
    private val scanner = registerForActivityResult(ScanContract()) { result ->
        result.contents?.let { model.prepare(it) }
    }
    private val permission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { allowed ->
        if (allowed) launchScanner()
        else MaterialAlertDialogBuilder(this).setMessage(R.string.pair_camera_denied)
            .setPositiveButton(android.R.string.ok, null).show()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        model = ViewModelProvider(this)[PairingModel::class.java]
        title = getString(R.string.pair_title)
        val content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            val inset = (20 * resources.displayMetrics.density).toInt()
            setPadding(inset, inset, inset, inset)
        }
        setContentView(ScrollView(this).apply { addView(content) })
        fun text() = TextView(this).also { view ->
            view.setTextIsSelectable(true)
            content.addView(view)
        }
        fun button(label: Int, action: () -> Unit) = MaterialButton(this).also { view ->
            view.setText(label)
            view.setOnClickListener { action() }
            content.addView(view)
        }
        text().setText(R.string.pair_description)
        val status = text().apply { accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE }
        val detail = text()
        val qr = button(R.string.pair_scan) {
            if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) launchScanner()
            else permission.launch(Manifest.permission.CAMERA)
        }
        val manual = button(R.string.pair_manual) { manual(false) }
        val trust = button(R.string.pair_verify) { model.begin() }
        val refresh = button(R.string.pair_check) { model.refresh() }
        val sync = button(R.string.sync_now) { model.synchronize() }
        val conflicts = button(R.string.sync_conflicts) { model.reviewConflicts() }
        val recoverSync = button(R.string.sync_review_recovery) { model.synchronize(recover = true) }
        val syncStatus = text().apply { accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE }
        val address = button(R.string.pair_address) { manual(true) }
        val cancel = button(R.string.pair_cancel) { model.cancel() }
        val forget = button(R.string.pair_forget) {
            MaterialAlertDialogBuilder(this).setMessage(R.string.pair_forget_confirm)
                .setPositiveButton(R.string.pair_forget) { _, _ -> model.forget() }
                .setNegativeButton(android.R.string.cancel, null).show()
        }
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                model.state.collect { state ->
                    status.setText(statusId(state.phase))
                    val details = listOfNotNull(
                        state.ip?.let { getString(R.string.pair_ip_status, it) },
                        state.fingerprint?.let { getString(R.string.pair_laptop_fingerprint, it.chunked(8).joinToString(" ")) },
                        state.identity?.let { getString(R.string.pair_device_fingerprint, it.chunked(8).joinToString(" ")) },
                        state.comparison?.let { getString(R.string.pair_comparison, it) }
                    )
                    detail.text = details.joinToString("\n\n")
                    val pending = state.phase in setOf(PairPhase.CONNECTING, PairPhase.AWAITING_APPROVAL)
                    trust.isVisible = state.phase == PairPhase.VERIFY_LAPTOP
                    qr.isVisible = !state.saved && !pending && !trust.isVisible
                    manual.isVisible = qr.isVisible
                    refresh.isVisible = state.saved && !pending
                    sync.isVisible = refresh.isVisible
                    conflicts.isVisible = refresh.isVisible
                    address.isVisible = refresh.isVisible
                    forget.isVisible = refresh.isVisible || state.phase == PairPhase.REPAIR
                    cancel.isVisible = pending || trust.isVisible
                }
            }
        }
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                model.syncState.collect { state ->
                    sync.isEnabled = !state.busy
                    conflicts.isEnabled = !state.busy
                    recoverSync.isVisible = state.recovery && !state.busy
                    syncStatus.text = when {
                        state.busy -> getString(R.string.sync_running)
                        state.error != null -> getString(R.string.sync_failed, state.error.replace('_',' '))
                        state.result != null -> getString(if (state.result.complete) R.string.sync_complete else R.string.sync_paused,
                            state.result.uploaded,state.result.downloaded,state.result.conflicts,state.result.held,state.lastSuccess.orEmpty()) +
                            if (state.result.pending) " " + getString(R.string.sync_pending) else ""
                        state.noConflicts -> getString(R.string.sync_no_conflicts)
                        state.localPending != null && state.remotePending != null -> getString(R.string.sync_waiting,
                            state.localPending,state.remotePending,state.lastSuccess.orEmpty())
                        else -> ""
                    }
                    state.conflict?.let { conflict ->
                        val message = getString(R.string.sync_conflict_details,conflict.reason.replace('_',' '),
                            conflict.candidate.json.toString(),conflict.laptop?.json?.toString().orEmpty())
                        val dialog = MaterialAlertDialogBuilder(this@PairingActivity).setTitle(R.string.sync_conflicts).setMessage(message)
                            .setNegativeButton(android.R.string.cancel) { _, _ -> model.dismissSyncReview() }
                            .setNeutralButton(R.string.sync_next_conflict) { _, _ -> model.reviewConflicts(conflict.offset + 1) }
                            .setOnCancelListener { model.dismissSyncReview() }
                        if (conflict.resolvable) dialog.setPositiveButton(R.string.sync_use_laptop) { _, _ ->
                            model.reviewConflicts(adopt = conflict)
                        }
                        dialog.show()
                    }
                    val review = state.review ?: return@collect
                    val examples = review.examples
                    val message = getString(R.string.sync_review_summary,review.upload,review.download,review.merge,review.skip,
                        review.conflicts,review.unsupported,review.archived,review.tombstones) +
                        if (examples.isEmpty()) "" else "\n\n" + examples.joinToString("\n")
                    MaterialAlertDialogBuilder(this@PairingActivity).setTitle(R.string.sync_review_title).setMessage(message)
                        .setPositiveButton(R.string.sync_review_confirm) { _, _ -> model.synchronize(confirm = true) }
                        .setNegativeButton(android.R.string.cancel) { _, _ -> model.dismissSyncReview() }
                        .setOnCancelListener { model.dismissSyncReview() }.show()
                }
            }
        }
        if (savedInstanceState == null || model.state.value.phase == PairPhase.UNPAIRED) model.refresh()
    }

    private fun launchScanner() = scanner.launch(ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE)
        .setPrompt(getString(R.string.pair_scan_prompt)).setBeepEnabled(false).setOrientationLocked(false))

    private fun manual(changeAddress: Boolean) {
        val content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            val inset = (20 * resources.displayMetrics.density).toInt()
            setPadding(inset, 0, inset, 0)
        }
        fun input(label: Int, flags: Int) = TextInputEditText(this).apply {
            inputType = flags or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
            imeOptions = android.view.inputmethod.EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
            isSaveEnabled = false
            content.addView(TextInputLayout(this@PairingActivity).also {
                it.hint = getString(label)
                it.addView(this)
            })
        }
        val ip = input(R.string.pair_ip, InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI)
        if (changeAddress) ip.setText(model.state.value.ip.orEmpty())
        val code = if (changeAddress) null else input(R.string.pair_offer, InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE)
        MaterialAlertDialogBuilder(this).setTitle(if (changeAddress) R.string.pair_address else R.string.pair_manual)
            .setView(content).setPositiveButton(android.R.string.ok) { _, _ ->
                if (code == null) model.refresh(ip.text.toString()) else model.prepare(code.text.toString(), ip.text.toString())
            }.setNegativeButton(android.R.string.cancel, null).show()
    }

    private fun statusId(phase: PairPhase) = when (phase) {
        PairPhase.UNPAIRED -> R.string.pair_not_paired
        PairPhase.VERIFY_LAPTOP -> R.string.pair_compare
        PairPhase.CONNECTING -> R.string.pair_connecting
        PairPhase.AWAITING_APPROVAL -> R.string.pair_awaiting
        PairPhase.PAIRED -> R.string.pair_paired
        PairPhase.UNAVAILABLE -> R.string.pair_unavailable
        PairPhase.EXPIRED -> R.string.pair_expired
        PairPhase.REVOKED -> R.string.pair_revoked
        PairPhase.FAILED -> R.string.pair_failed
        PairPhase.REPAIR -> R.string.pair_repair
    }
}
