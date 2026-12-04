# Handle an unavailable dependency

When the optional draw script or Python is missing, select from the preset directions manually and continue with the user's choice. When the avatar generator is missing or fails, return the complete prompt for manual rendering. Preserve the accepted character decisions when a draw, image or file operation fails.

Identify the affected step, explain the observable cause and offer the available fallback. Offer retry when it can change the outcome. If the chosen target directory cannot be written, show both Markdown documents for copying, or let the user choose another writable location. Report generated filenames only after checking that they exist.
