//go:build darwin && cgo && legacyexport

#import <Foundation/Foundation.h>
#import <Security/Security.h>
#import <LocalAuthentication/LocalAuthentication.h>

// Mirror desktop/native/unlock-macos.swift's service and file-based Keychain.
// Never add, overwrite, reset or migrate a key. The OS account must confirm
// this transfer even if the item would otherwise allow silent access.
int grLegacyAuthorize(const char *account, unsigned char *destination) {
    @autoreleasepool {
        LAContext *context = [[LAContext alloc] init];
        __block BOOL authorized = NO;
        dispatch_semaphore_t completed = dispatch_semaphore_create(0);
        if ([context canEvaluatePolicy:LAPolicyDeviceOwnerAuthentication error:NULL]) {
            [context evaluatePolicy:LAPolicyDeviceOwnerAuthentication
                    localizedReason:@"authorize the local transfer of your saved GateRook data"
                              reply:^(BOOL success, NSError *error) {
                                  authorized = success;
                                  dispatch_semaphore_signal(completed);
                              }];
            dispatch_semaphore_wait(completed, DISPATCH_TIME_FOREVER);
        }
        [context invalidate];
#if !__has_feature(objc_arc)
        [context release];
        dispatch_release(completed);
#endif
        if (!authorized) return 0;
        if (account[0] == 0) return 1;
        NSDictionary *query = @{
            (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
            (__bridge id)kSecAttrService: @"GateRook Vault Unlock",
            (__bridge id)kSecAttrAccount: [NSString stringWithUTF8String:account],
            (__bridge id)kSecUseDataProtectionKeychain: @NO,
            (__bridge id)kSecReturnData: @YES,
            (__bridge id)kSecMatchLimit: (__bridge id)kSecMatchLimitOne
        };
        CFTypeRef result = NULL;
        OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &result);
        BOOL valid = status == errSecSuccess && result &&
            CFGetTypeID(result) == CFDataGetTypeID() && CFDataGetLength(result) == 32;
        if (valid) CFDataGetBytes(result, CFRangeMake(0, 32), destination);
        if (result) CFRelease(result);
        return valid ? 1 : 0;
    }
}
