// The Linux client enumerates ALSA card directories before starting a call,
// although its capture and playback streams use the container PulseAudio server.
// Describe only Interva's own endpoints. Never expose host devices or procfs.
#define _GNU_SOURCE
#include <dirent.h>
#include <dlfcn.h>
#include <errno.h>
#include <string.h>

#define VIEW "/opt/interva/audio/asound"

static const char *directory(const char *path) {
    static const char *const names[][2] = {
        {"/proc/asound", VIEW},
        {"/proc/asound/card0", VIEW "/card0"},
        {"/proc/asound/card0/pcm0c", VIEW "/card0/pcm0c"},
        {"/proc/asound/card0/pcm0p", VIEW "/card0/pcm0p"},
    };
    for (size_t i = 0; i < sizeof names / sizeof names[0]; ++i) {
        size_t n = strlen(names[i][0]);
        if (strncmp(path, names[i][0], n) == 0 &&
            (path[n] == '\0' || strcmp(path + n, "/") == 0))
            return names[i][1];
    }
    return path;
}

DIR *opendir(const char *path) {
    DIR *(*open_dir)(const char *) = dlsym(RTLD_NEXT, "opendir");
    if (!open_dir) {
        errno = ENOSYS;
        return NULL;
    }
    return open_dir(directory(path));
}
