---
name: fake-gulp-import-shot
description: "Import a rendered shot into After Effects with Fake Gulp: scan the folder first, then import it with fake_gulp.import_shot."
---

# Import a shot with Fake Gulp

1. Run `fake_gulp.scan_folder` on the render folder and read the passes it finds.
2. Run `fake_gulp.import_shot` with `dry_run` true, then again without it.

See references/aovs.md for what each pass is for.
