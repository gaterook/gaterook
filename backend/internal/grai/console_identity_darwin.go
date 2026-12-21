//go:build darwin && cgo

package grai

/*
#cgo LDFLAGS: -framework CoreFoundation -framework Security
#include <Security/Security.h>
#include <unistd.h>
#include <stdlib.h>
#include <string.h>

#define CONSOLE_SIGNING " and certificate leaf[subject.OU] = \"3TQQT549QW\" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and !(entitlement[\"com.apple.security.get-task-allow\"] exists)"

// The workspace parent must be a signed desktop. For the daemon, match
// the running code and executable path against the CLI verified on disk.
// The migration controller has a separate, byte-pinned cross-app protocol.
static int console_guest(pid_t pid, const char *expected) {
 if (pid<=1) return 0;
 CFStringRef requirement = expected
    ? CFSTR("anchor apple generic and identifier \"com.gaterook.grai\"" CONSOLE_SIGNING)
    : CFSTR("anchor apple generic and identifier \"ai.msrv.gaterook.desktop\"" CONSOLE_SIGNING);
 int ok=0;
 SecCodeRef code=NULL;
 SecRequirementRef rule=NULL;
 SecStaticCodeRef guest=NULL, disk=NULL;
 CFDictionaryRef liveInfo=NULL, diskInfo=NULL;
 CFURLRef url=NULL;
 CFNumberRef number=CFNumberCreate(NULL,kCFNumberIntType,&pid);
 if (!number) return 0;
 const void *keys[]={kSecGuestAttributePid}, *values[]={number};
 CFDictionaryRef attrs=CFDictionaryCreate(NULL,keys,values,1,&kCFTypeDictionaryKeyCallBacks,&kCFTypeDictionaryValueCallBacks);
 if (!attrs || SecCodeCopyGuestWithAttributes(NULL,attrs,kSecCSDefaultFlags,&code)!=errSecSuccess ||
 SecRequirementCreateWithString(requirement,kSecCSDefaultFlags,&rule)!=errSecSuccess ||
 SecCodeCheckValidity(code,kSecCSStrictValidate,rule)!=errSecSuccess) goto done;
 if (!expected) {ok=1;goto done;}
 url=CFURLCreateFromFileSystemRepresentation(NULL,(const UInt8*)expected,strlen(expected),false);
 if(!url || SecCodeCopyStaticCode(code,kSecCSDefaultFlags,&guest)!=errSecSuccess ||
 SecStaticCodeCreateWithPath(url,kSecCSDefaultFlags,&disk)!=errSecSuccess ||
 SecCodeCopySigningInformation(guest,kSecCSDefaultFlags,&liveInfo)!=errSecSuccess ||
 SecCodeCopySigningInformation(disk,kSecCSDefaultFlags,&diskInfo)!=errSecSuccess) goto done;
 CFDataRef live=CFDictionaryGetValue(liveInfo,kSecCodeInfoUnique);
 CFDataRef pinned=CFDictionaryGetValue(diskInfo,kSecCodeInfoUnique);
 CFURLRef path=CFDictionaryGetValue(liveInfo,kSecCodeInfoMainExecutable);
 UInt8 bytes[4096];
 ok=live && pinned && CFEqual(live,pinned) && path &&
 CFURLGetFileSystemRepresentation(path,true,bytes,sizeof(bytes)) && strcmp((char*)bytes,expected)==0;
done:
 if (diskInfo) CFRelease(diskInfo);
 if (liveInfo) CFRelease(liveInfo);
 if (url) CFRelease(url);
 if (disk) CFRelease(disk);
 if (guest) CFRelease(guest);
 if (code) CFRelease(code);
 if (rule) CFRelease(rule);
 if (attrs) CFRelease(attrs);
 CFRelease(number);
 return ok;
}
*/
import "C"

import (
	"os"
	"path/filepath"
	"strings"
	"unsafe"
)

func trustedDesktopParent() bool {
	parent := os.Getppid()
	return C.console_guest(C.pid_t(parent), nil) == 1 && os.Getppid() == parent
}

func trustedDaemon(pid int, path string) bool {
	if pid <= 1 || pid == os.Getpid() || !filepath.IsAbs(path) || strings.ContainsRune(path, 0) {
		return false
	}
	value := C.CString(path)
	defer C.free(unsafe.Pointer(value))
	return C.console_guest(C.pid_t(pid), value) == 1
}
