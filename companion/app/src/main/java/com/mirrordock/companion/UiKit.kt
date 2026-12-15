package com.mirrordock.companion

import android.app.Activity
import android.content.Context
import android.content.DialogInterface
import android.content.res.ColorStateList
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.annotation.ColorRes
import androidx.annotation.DrawableRes
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.widget.SwitchCompat
import androidx.core.content.ContextCompat

/**
 * 动态卡片的统一组件入口（Aurora v2）。
 *
 * XML 只保留四页骨架；设备/文件/事件/设置卡片都由这里构造，保证：
 * 4dp 栅格、14sp 正文、48dp 最小触控、语义色成对出现、焦点可见。
 * 不引入 RecyclerView/Compose：现有规模（电脑/文件/事件均有上限）下
 * 直接 rebuild 容器足够，且能继续兼容 Android 8 与 TV D-pad。
 */
object Ui {
    const val THEME_SYSTEM = 0
    const val THEME_LIGHT = 1
    const val THEME_DARK = 2
    private const val THEME_PREFS = "ui_appearance"
    private const val THEME_KEY = "night_mode"

    fun applyTheme(context: Context) {
        when (themeMode(context)) {
            THEME_LIGHT -> androidx.appcompat.app.AppCompatDelegate.MODE_NIGHT_NO
            THEME_DARK -> androidx.appcompat.app.AppCompatDelegate.MODE_NIGHT_YES
            else -> androidx.appcompat.app.AppCompatDelegate.MODE_NIGHT_FOLLOW_SYSTEM
        }.let { androidx.appcompat.app.AppCompatDelegate.setDefaultNightMode(it) }
    }

    fun themeMode(context: Context): Int =
        context.getSharedPreferences(THEME_PREFS, Context.MODE_PRIVATE)
            .getInt(THEME_KEY, THEME_SYSTEM)

    fun setThemeMode(context: Context, mode: Int) {
        context.getSharedPreferences(THEME_PREFS, Context.MODE_PRIVATE)
            .edit().putInt(THEME_KEY, mode).apply()
    }

    fun dp(context: Context, value: Int): Int =
        (value * context.resources.displayMetrics.density + 0.5f).toInt()

    fun color(context: Context, @ColorRes res: Int): Int =
        ContextCompat.getColor(context, res)

    fun text(
        context: Context,
        value: CharSequence,
        sizeSp: Float = 14f,
        @ColorRes color: Int = R.color.text_primary,
        bold: Boolean = false,
    ): TextView = TextView(context).apply {
        text = value
        textSize = sizeSp
        setTextColor(color(context, color))
        if (bold) setTypeface(typeface, Typeface.BOLD)
        includeFontPadding = false
    }

    fun icon(
        context: Context,
        @DrawableRes res: Int,
        sizeDp: Int = 22,
        @ColorRes tint: Int = R.color.text_secondary,
    ): ImageView = ImageView(context).apply {
        setImageResource(res)
        val px = dp(context, sizeDp)
        layoutParams = LinearLayout.LayoutParams(px, px)
        setColorFilter(color(context, tint))
        contentDescription = null
    }

    fun vertical(context: Context, paddingDp: Int = 0): LinearLayout =
        LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
            )
            if (paddingDp > 0) setPadding(dp(context, paddingDp), dp(context, paddingDp), dp(context, paddingDp), dp(context, paddingDp))
        }

    fun horizontal(context: Context, centerVertical: Boolean = true): LinearLayout =
        LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
            )
            if (centerVertical) gravity = Gravity.CENTER_VERTICAL
        }

    fun card(context: Context, paddingDp: Int = 16): LinearLayout = vertical(context, paddingDp).apply {
        background = ContextCompat.getDrawable(context, R.drawable.bg_card)
        elevation = 0f
        clipToOutline = true
    }

    fun LinearLayout.margins(
        leftDp: Int = 0, topDp: Int = 0, rightDp: Int = 0, bottomDp: Int = 0,
    ): LinearLayout.LayoutParams {
        val lp = layoutParams.asLinearLayoutParams(context)
        lp.setMargins(dp(context, leftDp), dp(context, topDp), dp(context, rightDp), dp(context, bottomDp))
        layoutParams = lp
        return lp
    }

    fun View.margins(
        leftDp: Int = 0, topDp: Int = 0, rightDp: Int = 0, bottomDp: Int = 0,
    ) {
        val lp = layoutParams.asLinearLayoutParams(context)
        lp.setMargins(dp(context, leftDp), dp(context, topDp), dp(context, rightDp), dp(context, bottomDp))
        layoutParams = lp
    }

    /** 保留调用前的宽高（Ui.vertical 默认 MATCH_PARENT），避免加 margin 后塌成 wrap_content。 */
    private fun ViewGroup.LayoutParams?.asLinearLayoutParams(context: Context): LinearLayout.LayoutParams =
        (this as? LinearLayout.LayoutParams) ?: LinearLayout.LayoutParams(
            this?.width ?: ViewGroup.LayoutParams.WRAP_CONTENT,
            this?.height ?: ViewGroup.LayoutParams.WRAP_CONTENT,
        )

    fun primaryButton(context: Context, label: CharSequence): Button = Button(context).apply {
        text = label
        setTextColor(color(context, R.color.text_on_accent))
        textSize = 15f
        isAllCaps = false
        minimumHeight = dp(context, 50)
        stateListAnimator = null
        background = ContextCompat.getDrawable(context, R.drawable.bg_primary_gradient)
        setPadding(dp(context, 20), 0, dp(context, 20), 0)
        layoutParams = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        )
    }

    fun secondaryButton(context: Context, label: CharSequence, danger: Boolean = false): Button =
        Button(context).apply {
            text = label
            setTextColor(color(context, if (danger) R.color.danger else R.color.text_primary))
            textSize = 14f
            isAllCaps = false
            minimumHeight = dp(context, 48)
            stateListAnimator = null
            background = ContextCompat.getDrawable(context, R.drawable.bg_outline_button)
            setPadding(dp(context, 16), 0, dp(context, 16), 0)
        }

    fun chip(context: Context, label: CharSequence, selected: Boolean): TextView =
        TextView(context).apply {
            text = label
            textSize = 12.5f
            gravity = Gravity.CENTER
            minimumHeight = dp(context, 44)
            setPadding(dp(context, 14), 0, dp(context, 14), 0)
            setTextColor(color(context, if (selected) R.color.accent_on_tint else R.color.text_secondary))
            setTypeface(typeface, if (selected) Typeface.BOLD else Typeface.NORMAL)
            background = GradientDrawable().apply {
                cornerRadius = dp(context, 999).toFloat()
                setColor(color(context, if (selected) R.color.accent_tint else R.color.card_bg_subtle))
                if (!selected) setStroke(dp(context, 1), color(context, R.color.divider))
            }
            isClickable = true
            isFocusable = true
        }

    fun pill(
        context: Context,
        label: CharSequence,
        @ColorRes fg: Int,
        @ColorRes bg: Int,
    ): TextView = TextView(context).apply {
        text = label
        textSize = 11f
        setTextColor(color(context, fg))
        setTypeface(typeface, Typeface.BOLD)
        gravity = Gravity.CENTER
        setPadding(dp(context, 8), dp(context, 4), dp(context, 8), dp(context, 4))
        background = GradientDrawable().apply {
            cornerRadius = dp(context, 999).toFloat()
            setColor(color(context, bg))
        }
    }

    fun switchCompat(context: Context, checked: Boolean): SwitchCompat = SwitchCompat(context).apply {
        isChecked = checked
        isClickable = false
        isFocusable = false
        trackTintList = ColorStateList(
            arrayOf(intArrayOf(android.R.attr.state_checked), intArrayOf()),
            intArrayOf(color(context, R.color.accent), color(context, R.color.switch_track_off)),
        )
        thumbTintList = ColorStateList.valueOf(color(context, R.color.card_bg))
    }

    fun divider(context: Context): View = View(context).apply {
        layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(context, 1))
        setBackgroundColor(color(context, R.color.divider))
    }

    fun confirm(
        activity: Activity,
        title: String,
        message: String,
        positive: String,
        danger: Boolean = false,
        onConfirm: (DialogInterface) -> Unit,
    ) {
        AlertDialog.Builder(activity)
            .setTitle(title)
            .setMessage(message)
            .setPositiveButton(positive) { dialog, which -> onConfirm(dialog) }
            .setNegativeButton(android.R.string.cancel, null)
            .also { if (danger) it }
            .show()
    }
}
