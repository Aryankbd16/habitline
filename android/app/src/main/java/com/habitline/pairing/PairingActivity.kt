package com.habitline.pairing

import android.Manifest
import android.content.pm.PackageManager
import android.os.Bundle
import android.text.InputType
import android.view.View
import android.view.WindowManager
import android.widget.LinearLayout
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.core.view.isVisible
import androidx.core.view.updatePadding
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.textfield.TextInputEditText
import com.google.android.material.textfield.TextInputLayout
import com.habitline.R
import com.habitline.databinding.ActivityPairingBinding
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import kotlinx.coroutines.launch

class PairingActivity : AppCompatActivity() {
    private lateinit var model: PairingModel
    private lateinit var binding: ActivityPairingBinding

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
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        model = ViewModelProvider(this)[PairingModel::class.java]
        binding = ActivityPairingBinding.inflate(layoutInflater)
        setContentView(binding.root)

        val controller = WindowInsetsControllerCompat(window, binding.root)
        val lightBars = resources.getBoolean(R.bool.light_system_bars)
        controller.isAppearanceLightStatusBars = lightBars
        controller.isAppearanceLightNavigationBars = lightBars

        ViewCompat.setOnApplyWindowInsetsListener(binding.pairingRoot) { _, insets ->
            val sys = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            binding.pairingTopBar.updatePadding(top = sys.top, left = sys.left, right = sys.right)
            binding.pairingScroll.updatePadding(
                left = sys.left,
                right = sys.right,
                bottom = maxOf(sys.bottom, ime.bottom)
            )
            WindowInsetsCompat.CONSUMED
        }

        binding.pairingToolbar.setNavigationOnClickListener { finish() }
        binding.pairScan.setOnClickListener {
            if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) launchScanner()
            else permission.launch(Manifest.permission.CAMERA)
        }
        binding.pairManual.setOnClickListener { manual(false) }
        binding.pairVerify.setOnClickListener { model.begin() }
        binding.pairCheck.setOnClickListener { model.refresh() }
        binding.syncNow.setOnClickListener { model.synchronize() }
        binding.syncConflicts.setOnClickListener { model.reviewConflicts() }
        binding.syncReviewRecovery.setOnClickListener { model.synchronize(recover = true) }
        binding.pairAddress.setOnClickListener { manual(true) }
        binding.pairCancel.setOnClickListener { model.cancel() }
        binding.pairForget.setOnClickListener {
            MaterialAlertDialogBuilder(this).setMessage(R.string.pair_forget_confirm)
                .setPositiveButton(R.string.pair_forget) { _, _ -> model.forget() }
                .setNegativeButton(android.R.string.cancel, null).show()
        }

        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                model.state.collect { state ->
                    binding.pairStatus.setText(statusId(state.phase))
                    val (badgeText, badgeBg, badgeFg) = when (state.phase) {
                        PairPhase.PAIRED -> Triple(R.string.pair_status_badge_paired, R.drawable.bg_status_success, R.color.app_success)
                        PairPhase.CONNECTING, PairPhase.AWAITING_APPROVAL, PairPhase.VERIFY_LAPTOP ->
                            Triple(R.string.pair_status_badge_pending, R.drawable.bg_pill_soft, R.color.app_primary)
                        PairPhase.EXPIRED, PairPhase.REVOKED, PairPhase.FAILED, PairPhase.REPAIR, PairPhase.UNAVAILABLE ->
                            Triple(R.string.pair_status_badge_attention, R.drawable.bg_status_error, R.color.app_error)
                        PairPhase.UNPAIRED -> Triple(R.string.pair_status_badge_unpaired, R.drawable.bg_pill_elevated, R.color.app_muted)
                    }
                    binding.pairBadge.setText(badgeText)
                    binding.pairBadge.setBackgroundResource(badgeBg)
                    binding.pairBadge.setTextColor(getColor(badgeFg))

                    val details = listOfNotNull(
                        state.ip?.let { getString(R.string.pair_ip_status, it) },
                        state.fingerprint?.let { getString(R.string.pair_laptop_fingerprint, it.chunked(8).joinToString(" ")) },
                        state.identity?.let { getString(R.string.pair_device_fingerprint, it.chunked(8).joinToString(" ")) }
                    )
                    binding.pairSecurityCard.isVisible = details.isNotEmpty()
                    binding.pairDetail.text = details.joinToString("\n\n")

                    binding.pairComparisonCard.isVisible = state.comparison != null
                    binding.pairComparisonCode.text = state.comparison.orEmpty()

                    val pending = state.phase in setOf(PairPhase.CONNECTING, PairPhase.AWAITING_APPROVAL)
                    binding.pairVerify.isVisible = state.phase == PairPhase.VERIFY_LAPTOP
                    binding.pairScan.isVisible = !state.saved && !pending && !binding.pairVerify.isVisible
                    binding.pairManual.isVisible = binding.pairScan.isVisible
                    val showConnectedControls = state.saved && !pending
                    binding.pairSyncCard.isVisible = showConnectedControls
                    binding.pairCheck.isVisible = showConnectedControls
                    binding.pairAddress.isVisible = showConnectedControls
                    binding.pairForget.isVisible = showConnectedControls || state.phase == PairPhase.REPAIR
                    binding.pairManageCard.isVisible = binding.pairCheck.isVisible || binding.pairAddress.isVisible || binding.pairForget.isVisible
                    binding.pairCancel.isVisible = pending || binding.pairVerify.isVisible
                }
            }
        }

        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                model.syncState.collect { state ->
                    binding.syncNow.isEnabled = !state.busy
                    binding.syncConflicts.isEnabled = !state.busy
                    binding.syncProgress.isVisible = state.busy
                    binding.syncReviewRecovery.isVisible = state.recovery && !state.busy
                    val statusText = when {
                        state.busy -> getString(R.string.sync_running)
                        state.error != null -> getString(R.string.sync_failed, state.error.replace('_', ' '))
                        state.result != null -> getString(
                            if (state.result.complete) R.string.sync_complete else R.string.sync_paused,
                            state.result.uploaded, state.result.downloaded, state.result.conflicts,
                            state.result.held, state.lastSuccess.orEmpty()
                        ) + if (state.result.pending) " " + getString(R.string.sync_pending) else ""
                        state.noConflicts -> getString(R.string.sync_no_conflicts)
                        state.localPending != null && state.remotePending != null -> getString(
                            R.string.sync_waiting, state.localPending, state.remotePending, state.lastSuccess.orEmpty()
                        )
                        else -> ""
                    }
                    binding.syncStatus.isVisible = statusText.isNotBlank()
                    binding.syncStatus.text = statusText
                    binding.syncStatus.setTextColor(
                        getColor(
                            when {
                                state.error != null -> R.color.app_error
                                state.result?.complete == true -> R.color.app_success
                                else -> R.color.app_text
                            }
                        )
                    )

                    state.conflict?.let { conflict ->
                        val message = getString(
                            R.string.sync_conflict_details, conflict.reason.replace('_', ' '),
                            conflict.candidate.json.toString(), conflict.laptop?.json?.toString().orEmpty()
                        )
                        val dialog = MaterialAlertDialogBuilder(this@PairingActivity)
                            .setTitle(R.string.sync_conflicts)
                            .setMessage(message)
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
                    val message = getString(
                        R.string.sync_review_summary, review.upload, review.download, review.merge, review.skip,
                        review.conflicts, review.unsupported, review.archived, review.tombstones
                    ) + if (examples.isEmpty()) "" else "\n\n" + examples.joinToString("\n")
                    MaterialAlertDialogBuilder(this@PairingActivity)
                        .setTitle(R.string.sync_review_title)
                        .setMessage(message)
                        .setPositiveButton(R.string.sync_review_confirm) { _, _ -> model.synchronize(confirm = true) }
                        .setNegativeButton(android.R.string.cancel) { _, _ -> model.dismissSyncReview() }
                        .setOnCancelListener { model.dismissSyncReview() }
                        .show()
                }
            }
        }
        if (savedInstanceState == null || model.state.value.phase == PairPhase.UNPAIRED) model.refresh()
    }

    private fun launchScanner() = scanner.launch(
        ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE)
            .setPrompt(getString(R.string.pair_scan_prompt)).setBeepEnabled(false).setOrientationLocked(false)
    )

    private fun manual(changeAddress: Boolean) {
        val content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            val inset = (20 * resources.displayMetrics.density).toInt()
            setPadding(inset, (8 * resources.displayMetrics.density).toInt(), inset, 0)
        }
        fun input(label: Int, flags: Int) = TextInputEditText(this).apply {
            inputType = flags or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
            imeOptions = android.view.inputmethod.EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
            isSaveEnabled = false
            content.addView(TextInputLayout(this@PairingActivity, null, com.google.android.material.R.attr.textInputOutlinedStyle).also {
                it.hint = getString(label)
                val r = 14f * resources.displayMetrics.density
                it.setBoxCornerRadii(r, r, r, r)
                it.addView(this)
            }, LinearLayout.LayoutParams(-1, -2).apply {
                bottomMargin = (10 * resources.displayMetrics.density).toInt()
            })
        }
        val ip = input(R.string.pair_ip, InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI)
        if (changeAddress) ip.setText(model.state.value.ip.orEmpty())
        val code = if (changeAddress) null else input(R.string.pair_offer, InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE)
        MaterialAlertDialogBuilder(this)
            .setTitle(if (changeAddress) R.string.pair_address else R.string.pair_manual)
            .setView(content)
            .setPositiveButton(android.R.string.ok) { _, _ ->
                if (code == null) model.refresh(ip.text.toString()) else model.prepare(code.text.toString(), ip.text.toString())
            }
            .setNegativeButton(android.R.string.cancel, null)
            .show()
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
