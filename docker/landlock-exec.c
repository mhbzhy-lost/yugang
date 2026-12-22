#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

#if !defined(__x86_64__) && !defined(__aarch64__)
#error "Unsupported architecture: landlock-exec requires x86_64 or aarch64"
#endif

/* Linux Landlock syscall numbers (identical on x86_64 and aarch64) */
#ifndef __NR_landlock_create_ruleset
#define __NR_landlock_create_ruleset 444
#endif
#ifndef __NR_landlock_add_rule
#define __NR_landlock_add_rule 445
#endif
#ifndef __NR_landlock_restrict_self
#define __NR_landlock_restrict_self 446
#endif

#ifndef LANDLOCK_CREATE_RULESET_VERSION
#define LANDLOCK_CREATE_RULESET_VERSION (1U << 0)
#endif
#ifndef LANDLOCK_RULE_PATH_BENEATH
#define LANDLOCK_RULE_PATH_BENEATH 1
#endif

/* ABI v1 */
#define LL_ACCESS_FS_EXECUTE     (1ULL << 0)
#define LL_ACCESS_FS_WRITE_FILE  (1ULL << 1)
#define LL_ACCESS_FS_READ_FILE   (1ULL << 2)
#define LL_ACCESS_FS_READ_DIR    (1ULL << 3)
#define LL_ACCESS_FS_REMOVE_DIR  (1ULL << 4)
#define LL_ACCESS_FS_REMOVE_FILE (1ULL << 5)
#define LL_ACCESS_FS_MAKE_CHAR   (1ULL << 6)
#define LL_ACCESS_FS_MAKE_DIR    (1ULL << 7)
#define LL_ACCESS_FS_MAKE_REG    (1ULL << 8)
#define LL_ACCESS_FS_MAKE_SOCK   (1ULL << 9)
#define LL_ACCESS_FS_MAKE_FIFO   (1ULL << 10)
#define LL_ACCESS_FS_MAKE_BLOCK  (1ULL << 11)
#define LL_ACCESS_FS_MAKE_SYM    (1ULL << 12)
/* ABI v2 */
#define LL_ACCESS_FS_REFER       (1ULL << 13)
/* ABI v3 */
#define LL_ACCESS_FS_TRUNCATE    (1ULL << 14)
/* ABI v5 */
#define LL_ACCESS_FS_IOCTL_DEV   (1ULL << 15)

/* ABI v6 */
#define LL_SCOPE_ABSTRACT_UNIX_SOCKET (1ULL << 0)
#define LL_SCOPE_SIGNAL               (1ULL << 1)

struct ll_ruleset_attr {
    uint64_t handled_access_fs;
    uint64_t handled_access_net;
    uint64_t scoped;
};

struct ll_path_beneath_attr {
    uint64_t allowed_access;
    int32_t parent_fd;
} __attribute__((packed));

_Static_assert(sizeof(struct ll_ruleset_attr) == 24, "ll_ruleset_attr must be 24 bytes");
_Static_assert(sizeof(struct ll_path_beneath_attr) == 12, "ll_path_beneath_attr must be 12 bytes");

static uint64_t compute_handled_fs(long abi) {
    uint64_t fs = (1ULL << 13) - 1ULL; /* ABI v1 */
    if (abi >= 2) fs |= LL_ACCESS_FS_REFER;
    if (abi >= 3) fs |= LL_ACCESS_FS_TRUNCATE;
    if (abi >= 5) fs |= LL_ACCESS_FS_IOCTL_DEV;
    return fs;
}

static int add_path_rule(int ruleset_fd, const char *path, uint64_t access, int require_dir, int ignore_enoent) {
    int flags = O_PATH | O_CLOEXEC | (require_dir ? O_DIRECTORY : 0);
    int fd = open(path, flags);
    if (fd < 0) {
        if (ignore_enoent && errno == ENOENT) {
            return 0;
        }
        fprintf(stderr, "landlock-exec: open(%s) failed: %s\n", path, strerror(errno));
        return -1;
    }

    struct ll_path_beneath_attr beneath;
    memset(&beneath, 0, sizeof(beneath));
    beneath.allowed_access = access;
    beneath.parent_fd = fd;

    int rc = (int)syscall(__NR_landlock_add_rule, ruleset_fd, LANDLOCK_RULE_PATH_BENEATH, &beneath, 0);
    int saved_errno = errno;
    close(fd);
    if (rc != 0) {
        fprintf(stderr, "landlock-exec: add_rule(%s, 0x%llx) failed: %s\n",
                path, (unsigned long long)access, strerror(saved_errno));
        return -1;
    }
    return 0;
}

static volatile sig_atomic_t got_term_sig = 0;
static volatile sig_atomic_t g_child_pid = 0;

static void on_term_signal(int sig) {
    if (got_term_sig == 0) {
        got_term_sig = sig;
    }
    pid_t c = (pid_t)g_child_pid;
    if (c > 0) {
        kill(c, SIGKILL); /* async-signal-safe: 立即唤醒 waitpid，消除信号竞态窗口 */
    }
}

static int enter_child_signal_subscope(void) {
    struct ll_ruleset_attr sub;
    memset(&sub, 0, sizeof(sub));
    sub.scoped = LL_SCOPE_ABSTRACT_UNIX_SOCKET | LL_SCOPE_SIGNAL;
    int sub_fd = (int)syscall(__NR_landlock_create_ruleset, &sub, sizeof(sub), 0);
    if (sub_fd < 0) return -1;
    int rc = (int)syscall(__NR_landlock_restrict_self, sub_fd, 0);
    close(sub_fd);
    return rc;
}

static int install_term_handlers(void) {
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_term_signal;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = 0; /* 不设 SA_RESTART，确保 waitpid 在信号到达时立即返回 EINTR */
    if (sigaction(SIGTERM, &sa, NULL) != 0 ||
        sigaction(SIGINT, &sa, NULL) != 0 ||
        sigaction(SIGHUP, &sa, NULL) != 0) {
        fprintf(stderr, "landlock-exec: sigaction install failed: %s\n", strerror(errno));
        return -1;
    }
    return 0;
}

static void restore_default_handlers(void) {
    struct sigaction dfl;
    memset(&dfl, 0, sizeof(dfl));
    dfl.sa_handler = SIG_DFL;
    sigemptyset(&dfl.sa_mask);
    dfl.sa_flags = 0;
    sigaction(SIGTERM, &dfl, NULL);
    sigaction(SIGINT, &dfl, NULL);
    sigaction(SIGHUP, &dfl, NULL);
}

int main(int argc, char *argv[]) {
    long abi = syscall(444, NULL, 0, 1);
    if (abi < 6) {
        fprintf(stderr, "landlock-exec: Landlock ABI >= 6 required for single-UID signal isolation (abi=%ld, errno=%d)\n", abi, errno);
        return 126;
    }

    if (argc == 2 && strcmp(argv[1], "--probe") == 0) {
        printf("landlock-exec probe ok (abi=%ld)\n", abi);
        return 0;
    }

    if (argc < 6 || strcmp(argv[4], "--") != 0 || argv[5][0] == '\0') {
        fprintf(stderr, "usage: landlock-exec <chatDir> <execTmpDir> <binDir> -- <cmd> [args...]\n");
        return 126;
    }

    char chat_real[PATH_MAX];
    char tmp_real[PATH_MAX];
    char bin_real[PATH_MAX];
    if (realpath(argv[1], chat_real) == NULL || chat_real[0] != '/') {
        fprintf(stderr, "landlock-exec: invalid chatDir: %s (%s)\n", argv[1], strerror(errno));
        return 126;
    }
    if (realpath(argv[2], tmp_real) == NULL || tmp_real[0] != '/') {
        fprintf(stderr, "landlock-exec: invalid execTmpDir: %s (%s)\n", argv[2], strerror(errno));
        return 126;
    }
    if (realpath(argv[3], bin_real) == NULL || bin_real[0] != '/') {
        fprintf(stderr, "landlock-exec: invalid binDir: %s (%s)\n", argv[3], strerror(errno));
        return 126;
    }

    uint64_t handled_fs = compute_handled_fs(abi);
    struct ll_ruleset_attr attr;
    memset(&attr, 0, sizeof(attr));
    attr.handled_access_fs = handled_fs;
    attr.handled_access_net = 0;
    attr.scoped = LL_SCOPE_ABSTRACT_UNIX_SOCKET | LL_SCOPE_SIGNAL;
    size_t attr_size = sizeof(attr);

    int ruleset_fd = (int)syscall(__NR_landlock_create_ruleset, &attr, attr_size, 0);
    if (ruleset_fd < 0) {
        fprintf(stderr, "landlock-exec: create_ruleset failed (abi=%ld): %s\n", abi, strerror(errno));
        return 126;
    }

    static const char *const ro_dirs[] = {
        "/usr",
        "/lib",
        "/lib64",
        "/bin",
        "/sbin",
        "/etc",
        "/opt",
        NULL
    };
    uint64_t ro_access = (LL_ACCESS_FS_EXECUTE | LL_ACCESS_FS_READ_FILE | LL_ACCESS_FS_READ_DIR) & handled_fs;
    for (int i = 0; ro_dirs[i] != NULL; i++) {
        if (add_path_rule(ruleset_fd, ro_dirs[i], ro_access, 0, 1) != 0) {
            close(ruleset_fd);
            return 126;
        }
    }
    if (add_path_rule(ruleset_fd, bin_real, ro_access, 1, 0) != 0) {
        close(ruleset_fd);
        return 126;
    }

    static const char *const rw_devs[] = {
        "/dev/null",
        "/dev/zero",
        "/dev/urandom",
        NULL
    };
    uint64_t dev_access = (LL_ACCESS_FS_READ_FILE | LL_ACCESS_FS_WRITE_FILE | LL_ACCESS_FS_TRUNCATE) & handled_fs;
    for (int i = 0; rw_devs[i] != NULL; i++) {
        if (add_path_rule(ruleset_fd, rw_devs[i], dev_access, 0, 0) != 0) {
            close(ruleset_fd);
            return 126;
        }
    }

    uint64_t chat_access = handled_fs & ~(
        LL_ACCESS_FS_MAKE_SYM |
        LL_ACCESS_FS_MAKE_FIFO |
        LL_ACCESS_FS_MAKE_SOCK |
        LL_ACCESS_FS_MAKE_CHAR |
        LL_ACCESS_FS_MAKE_BLOCK
    );
    uint64_t tmp_access = handled_fs & ~(
        LL_ACCESS_FS_MAKE_SYM |
        LL_ACCESS_FS_MAKE_CHAR |
        LL_ACCESS_FS_MAKE_BLOCK
    );
    if (add_path_rule(ruleset_fd, chat_real, chat_access, 1, 0) != 0 ||
        add_path_rule(ruleset_fd, tmp_real, tmp_access, 1, 0) != 0) {
        close(ruleset_fd);
        return 126;
    }

    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) {
        fprintf(stderr, "landlock-exec: prctl(PR_SET_NO_NEW_PRIVS) failed: %s\n", strerror(errno));
        close(ruleset_fd);
        return 126;
    }

    if (syscall(__NR_landlock_restrict_self, ruleset_fd, 0) != 0) {
        fprintf(stderr, "landlock-exec: landlock_restrict_self failed: %s\n", strerror(errno));
        close(ruleset_fd);
        return 126;
    }

    close(ruleset_fd);

    sigset_t block_mask;
    sigset_t old_mask;
    sigemptyset(&block_mask);
    sigaddset(&block_mask, SIGTERM);
    sigaddset(&block_mask, SIGINT);
    sigaddset(&block_mask, SIGHUP);
    if (sigprocmask(SIG_BLOCK, &block_mask, &old_mask) != 0) {
        fprintf(stderr, "landlock-exec: sigprocmask(SIG_BLOCK) failed: %s\n", strerror(errno));
        return 126;
    }

    if (install_term_handlers() != 0) {
        return 126;
    }

    pid_t child = fork();
    if (child < 0) {
        fprintf(stderr, "landlock-exec: fork failed: %s\n", strerror(errno));
        return 126;
    }

    if (child == 0) {
        restore_default_handlers();
        sigprocmask(SIG_SETMASK, &old_mask, NULL);
        if (enter_child_signal_subscope() != 0) {
            fprintf(stderr, "landlock-exec: child signal subscope failed: %s\n", strerror(errno));
            _exit(126);
        }
        execv(argv[5], &argv[5]);
        fprintf(stderr, "landlock-exec: execv(%s) failed: %s\n", argv[5], strerror(errno));
        _exit(126);
    }

    g_child_pid = (sig_atomic_t)child;
    if (got_term_sig != 0) {
        kill(child, SIGKILL);
    }
    sigprocmask(SIG_SETMASK, &old_mask, NULL);

    int status = 0;
    pid_t waited = -1;
    while (got_term_sig == 0) {
        waited = waitpid(child, &status, 0);
        if (waited == child) {
            break;
        }
        if (waited < 0 && errno == EINTR) {
            continue;
        }
        break;
    }

    /* LL_SCOPE_SIGNAL 保证 kill(-1, SIGKILL) 仅波及当前域内所有后代（含 setsid() 逃逸孙进程），不伤及宿主或其他会话 */
    for (int round = 0; round < 16; round++) {
        if (kill(-1, SIGKILL) != 0) break;
        usleep(1000);
    }
    while (waitpid(-1, NULL, WNOHANG) > 0) {}

    if (got_term_sig != 0) {
        int sig = (int)got_term_sig;
        struct sigaction dfl;
        memset(&dfl, 0, sizeof(dfl));
        dfl.sa_handler = SIG_DFL;
        sigemptyset(&dfl.sa_mask);
        dfl.sa_flags = 0;
        sigaction(sig, &dfl, NULL);
        raise(sig);
        return 128 + sig;
    }
    if (waited == child && WIFEXITED(status)) {
        return WEXITSTATUS(status);
    }
    if (waited == child && WIFSIGNALED(status)) {
        return 128 + WTERMSIG(status);
    }
    return 126;
}
