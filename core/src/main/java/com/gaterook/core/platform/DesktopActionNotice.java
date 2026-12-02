package com.gaterook.core.platform;

/** An inbox with new actionable items. An empty title dismisses its previous desktop notification. */
public record DesktopActionNotice(String id, String title, String body, String route) {}
