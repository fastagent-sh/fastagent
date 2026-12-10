Use the `ci-triage` skill to investigate failing checks for: $ARGUMENTS

Accept either a PR reference (`owner/repo#123`, calling `github_get_thread` first to get `headSha` and source context) or a repository + git ref (`owner/repo main` / `owner/repo <sha>`). Call `github_get_ci_failures`, distinguish real bugs from CI flakes, and give the exact reproduction command and smallest grounded fix.
