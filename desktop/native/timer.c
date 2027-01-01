// An optional Windows timing signal for the 120 Hz match worker.
// No arguments, settings, file lookup or network access. The only output is
// a byte when the monotonic deadline arrives. The worker decides how far to advance.
#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0A00
#include <windows.h>

enum { HZ = 120, HUNDRED_NS = 10000000 };

static int run(HANDLE timer, HANDLE input, HANDLE output) {
    LARGE_INTEGER freq, now, due;
    if (!QueryPerformanceFrequency(&freq) || freq.QuadPart < HZ || !QueryPerformanceCounter(&now)) return 3;
    const LONGLONG period = freq.QuadPart / HZ;
    const LONGLONG fraction = freq.QuadPart % HZ;
    LONGLONG carry = fraction;
    LONGLONG next = now.QuadPart + period;
    const BYTE pulse = 1;

    for (;;) {
        if (!QueryPerformanceCounter(&now)) return 4;
        if (now.QuadPart < next) {
            // Round away from zero. The requested interval is always <= one period.
            const LONGLONG delay = next - now.QuadPart;
            due.QuadPart = -((delay * HUNDRED_NS + freq.QuadPart - 1) / freq.QuadPart);
            if (!SetWaitableTimer(timer, &due, 0, NULL, NULL, FALSE)) return 5;
            if (WaitForSingleObject(timer, 1000) != WAIT_OBJECT_0) return 6;
            continue;
        }
        // Losing either pipe ends this process, including when a parent dies during a match.
        DWORD available = 0, sent = 0;
        if (!PeekNamedPipe(input, NULL, 0, NULL, &available, NULL) || available) return 0;
        if (!WriteFile(output, &pulse, 1, &sent, NULL) || sent != 1) return 0;
        // One pulse however late, then the next deadline of the same grid. The worker has set its
        // own clock between these deadlines. A whole second is HZ of them, so the loop stays short.
        next += (now.QuadPart - next) / freq.QuadPart * freq.QuadPart;
        do {
            next += period;
            carry += fraction;
            if (carry >= HZ) { next++; carry -= HZ; }
        } while (next <= now.QuadPart);
    }
}

int main(void) {
    HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
    HANDLE output = GetStdHandle(STD_OUTPUT_HANDLE);
    if (GetFileType(input) != FILE_TYPE_PIPE || GetFileType(output) != FILE_TYPE_PIPE) return 1;
    HANDLE timer = CreateWaitableTimerExW(NULL, NULL, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,
                                         SYNCHRONIZE | TIMER_MODIFY_STATE);
    if (!timer) return 2;
    const int code = run(timer, input, output);
    CloseHandle(timer);
    return code;
}
