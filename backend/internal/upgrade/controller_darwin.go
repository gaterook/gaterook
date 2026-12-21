//go:build darwin && cgo

package upgrade

/*
#cgo LDFLAGS: -framework CoreFoundation -framework Security
#include <Security/Security.h>
#include <unistd.h>
#include <stdlib.h>
#include <string.h>

#define WORKSPACE_SIGNING " and certificate leaf[subject.OU] = \"3TQQT549QW\" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and !(entitlement[\"com.apple.security.get-task-allow\"] exists)"

// SecCodeCheckValidity examines the live guest identified by the OS. Also
// compare its main executable and code identity to the approved disk image.
// The PID and path are taken from the controller's own child process handle.
static int approved_guest(pid_t pid, int kind, const char *expected) {
 if (pid<=1) return 0;
 CFStringRef requirement=NULL;
 switch(kind) {
 case 1: requirement=CFSTR("anchor apple generic and identifier \"com.gaterook.workspace.core\"" WORKSPACE_SIGNING);break;
 case 2: requirement=CFSTR("anchor apple generic and identifier \"com.gaterook.workspace.export\"" WORKSPACE_SIGNING);break;
 case 3: requirement=CFSTR("anchor apple generic and identifier \"com.gaterook.grai\"" WORKSPACE_SIGNING);break;
 case 4: requirement=CFSTR("anchor apple generic and identifier \"ai.msrv.gaterook.desktop\"" WORKSPACE_SIGNING);break;
 default: return 0;
 }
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
static int controller(void) {
 pid_t parent=getppid();
 return approved_guest(parent,1,NULL) && getppid()==parent;
}
*/
import "C"

import (
	"os"
	"path/filepath"
	"strings"
	"unsafe"
)

func trustedController() bool { return C.controller() == 1 }

// TrustedDesktopParent verifies the live desktop that launched this core.
// A standalone invocation of a signed core must not confer desktop access.
func TrustedDesktopParent() bool {
	parent := os.Getppid()
	return C.approved_guest(C.pid_t(parent), 4, nil) == 1 && os.Getppid() == parent
}

func TrustedExecution(pid int, path, role, purpose string) bool {
	if pid <= 1 || !filepath.IsAbs(path) || strings.ContainsRune(path, 0) {
		return false
	}
	var kind int
	switch {
	case role == Source && pid != os.Getpid() && (purpose == Services || purpose == Trackers || purpose == History):
		kind = 2
	case role == Target && purpose == Services && pid != os.Getpid():
		kind = 3
	case role == Target && (purpose == Trackers || purpose == History) && pid == os.Getpid():
		kind = 1
	default:
		return false
	}
	value := C.CString(path)
	defer C.free(unsafe.Pointer(value))
	return C.approved_guest(C.pid_t(pid), C.int(kind), value) == 1
}
