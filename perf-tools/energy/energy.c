// System energy sampler: reads the SoC "Energy Model" counters through IOReport (no root needed). Prints joules used between two
// sample points: on each line read from stdin, prints the delta since the previous line (or since the start).
#include <CoreFoundation/CoreFoundation.h>
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <mach/mach_time.h>
typedef struct IOReportSubscription *IOReportSubscriptionRef;
extern CFDictionaryRef IOReportCopyChannelsInGroup(CFStringRef, CFStringRef, uint64_t, uint64_t, uint64_t);
extern IOReportSubscriptionRef IOReportCreateSubscription(void *, CFMutableDictionaryRef, CFMutableDictionaryRef *, uint64_t, CFTypeRef);
extern CFDictionaryRef IOReportCreateSamples(IOReportSubscriptionRef, CFMutableDictionaryRef, CFTypeRef);
extern CFDictionaryRef IOReportCreateSamplesDelta(CFDictionaryRef, CFDictionaryRef, CFTypeRef);
extern CFStringRef IOReportChannelGetChannelName(CFDictionaryRef);
extern CFStringRef IOReportChannelGetGroup(CFDictionaryRef);
extern CFStringRef IOReportChannelGetSubGroup(CFDictionaryRef);
extern CFStringRef IOReportChannelGetUnitLabel(CFDictionaryRef);
extern int64_t IOReportSimpleGetIntegerValue(CFDictionaryRef, int32_t);
extern void IOReportIterate(CFDictionaryRef, int (^)(CFDictionaryRef));
static void str(CFStringRef s, char *b, size_t n) { b[0] = 0; if (s) CFStringGetCString(s, b, n, kCFStringEncodingUTF8); }
int main(void) {
  CFDictionaryRef ch = IOReportCopyChannelsInGroup(CFSTR("Energy Model"), NULL, 0, 0, 0);
  if (!ch) { printf("{\"error\":\"no Energy Model group\"}\n"); return 1; }
  CFMutableDictionaryRef mch = CFDictionaryCreateMutableCopy(kCFAllocatorDefault, 0, ch), sub = NULL;
  IOReportSubscriptionRef s = IOReportCreateSubscription(NULL, mch, &sub, 0, NULL);
  if (!s) { printf("{\"error\":\"no subscription\"}\n"); return 1; }
  CFDictionaryRef prev = IOReportCreateSamples(s, sub, NULL);
  mach_timebase_info_data_t tb; mach_timebase_info(&tb); uint64_t t0 = mach_absolute_time();
  char line[64]; printf("{\"ready\":1}\n"); fflush(stdout);
  while (fgets(line, sizeof line, stdin)) {
    CFDictionaryRef now = IOReportCreateSamples(s, sub, NULL); uint64_t t1 = mach_absolute_time();
    double secs = (double)(t1 - t0) * tb.numer / tb.denom / 1e9;
    CFDictionaryRef d = IOReportCreateSamplesDelta(prev, now, NULL);
    printf("{\"secs\":%.3f,\"ch\":{", secs); __block int first = 1;
    IOReportIterate(d, ^int(CFDictionaryRef c) {
      char name[128], unit[32]; str(IOReportChannelGetChannelName(c), name, sizeof name); str(IOReportChannelGetUnitLabel(c), unit, sizeof unit);
      int64_t v = IOReportSimpleGetIntegerValue(c, 0); double j = v;
      if (strstr(unit, "nJ")) j = v / 1e9; else if (strstr(unit, "uJ")) j = v / 1e6; else if (strstr(unit, "mJ")) j = v / 1e3;
      if (v != 0) { printf("%s\"%s\":%.5f", first ? "" : ",", name, j); first = 0; }
      return 0;
    });
    printf("}}\n"); fflush(stdout);
    CFRelease(d); CFRelease(prev); prev = now; t0 = t1;
  }
  return 0;
}
