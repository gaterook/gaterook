# Generating a Python installer

Package a Python desktop application for Windows with Nuitka standalone compilation and Inno Setup. Begin by recording the entry module, application name, version, architecture, publisher, icon, included data and framework-specific runtime requirements. Measure baseline startup time, distribution size and a clean installation before changing the build.

## Compile and inspect the distribution

Use a reproducible Python environment matching the target architecture. Build a standalone directory and capture a compiler report, for example `python -m nuitka --standalone --output-dir=build --report=build/report.xml app.py`. Include plugins and data files required by the actual GUI or automation libraries. Build from an ASCII working directory if the installed compiler toolchain cannot handle the source path. Check the executable at its actual output location.

Choose 32-bit only when the dependency stack supports it and measurements justify it. Match every native extension, library and redistributable to the chosen architecture. For Tkinter, include the Tcl/Tk runtime, themes and assets. For Qt, keep the Windows platform plugin and the image, style and input plugins the application uses. Keep licensed runtime notices, certificates and browser assets that a supported workflow needs.

Compare the compiler report and loaded DLLs against the distribution tree. Start with unused optional imports, development tools, examples, documentation and unused GUI plugins. Apply exclusions individually to a disposable copy, exercise startup and the dependent feature after each change, and restore files needed by delayed imports or plugins. Compare the total bytes saved and cold-start measurements with the baseline.

## Build the installer

Create an Inno Setup 6 project with a stable `AppId`, a versioned output file and architecture settings matching the executable. Populate `[Setup]`, `[Files]`, `[Icons]` and `[Run]` from the confirmed project metadata. Ship the complete tested standalone tree; exclude compiler temporary executables. Use `ArchitecturesInstallIn64BitMode=x64compatible` when a 64-bit build requires it. Configure required Visual C++ runtime installation or a supported static-linking arrangement. Keep user data outside the installation directory and preserve it across upgrade and uninstall.

## Verify the final artifact

Test the installed and uninstalled product in a clean Windows environment of each supported architecture. Exercise startup, dynamic features, assets, upgrade over the previous release, shortcuts and uninstall. Diagnose silent startup by running the installed executable from a console and checking for missing runtime DLLs, dependencies, resources and write permissions. Check the publisher signature and installer signing configuration when Windows displays an unexpected publisher warning. Report installer bytes, installed size, startup time and the tested scenarios with the build tool versions.
