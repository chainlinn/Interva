// Call the same directory API as the client. ls stats paths before opendir,
// and some build hosts do not have an ALSA kernel module at all.
#include <assert.h>
#include <dirent.h>
#include <string.h>

static void contains(const char *path, const char *name) {
    DIR *dir = opendir(path);
    assert(dir);
    struct dirent *entry;
    while ((entry = readdir(dir)) && strcmp(entry->d_name, name)) {}
    assert(entry);
    closedir(dir);
}

int main(void) {
    contains("/proc/asound", "card0");
    contains("/proc/asound/card0/", "pcm0c");
    contains("/usr/bin", "ls");
    return 0;
}
