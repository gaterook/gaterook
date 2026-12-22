//go:build darwin && cgo

package grai

/*
#cgo LDFLAGS: -framework CoreFoundation -framework Security
#include <Security/Security.h>
#include <unistd.h>

#define CONSOLE_SIGNING " and certificate leaf[subject.OU] = \"3TQQT549QW\" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and !(entitlement[\"com.apple.security.get-task-allow\"] exists)"

// The workspace parent must be a signed desktop and the daemon a signed GRAI.
// Its path and version may differ from the installed CLI: the copy in Claude
// Desktop can start the daemon, and an update replaces the CLI under it.
// The migration controller has a separate, byte-pinned cross-app protocol.
static int console_guest(pid_t pid, int daemon) {
 if (pid<=1) return 0;
 CFStringRef requirement = daemon
    ? CFSTR("anchor apple generic and identifier \"com.gaterook.grai\"" CONSOLE_SIGNING)
    : CFSTR("anchor apple generic and identifier \"ai.msrv.gaterook.desktop\"" CONSOLE_SIGNING);
 int ok=0;
 SecCodeRef code=NULL;
 SecRequirementRef rule=NULL;
 CFNumberRef number=CFNumberCreate(NULL,kCFNumberIntType,&pid);
 if (!number) return 0;
 const void *keys[]={kSecGuestAttributePid}, *values[]={number};
 CFDictionaryRef attrs=CFDictionaryCreate(NULL,keys,values,1,&kCFTypeDictionaryKeyCallBacks,&kCFTypeDictionaryValueCallBacks);
 ok=attrs && SecCodeCopyGuestWithAttributes(NULL,attrs,kSecCSDefaultFlags,&code)==errSecSuccess &&
 SecRequirementCreateWithString(requirement,kSecCSDefaultFlags,&rule)==errSecSuccess &&
 SecCodeCheckValidity(code,kSecCSStrictValidate,rule)==errSecSuccess;
 if (code) CFRelease(code);
 if (rule) CFRelease(rule);
 if (attrs) CFRelease(attrs);
 CFRelease(number);
 return ok;
}
*/
import "C"

import "os"

func trustedDesktopParent() bool {
	parent := os.Getppid()
	return C.console_guest(C.pid_t(parent), 0) == 1 && os.Getppid() == parent
}

func trustedDaemon(pid int) bool {
	return pid > 1 && pid != os.Getpid() && C.console_guest(C.pid_t(pid), 1) == 1
}
