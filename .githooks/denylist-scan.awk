# Shared by pre-commit and commit-msg. The first file is the private denylist: one literal string per
# line (UTF-8; a BOM is fine), matched case-insensitively (ASCII; the hooks run awk with LC_ALL=C); blank lines and lines starting with # are skipped. The
# second file is a `git diff -U0 --no-prefix` (mode=diff) or a commit message (mode=msg). Reports
# where a denylisted string appears and which denylist line matched, never the string itself.
# Exit 1 when anything matched.

FILENAME == ARGV[1] {
  if (FNR == 1) sub(/^\357\273\277/, "")
  sub(/\r$/, "")
  gsub(/^[ \t]+|[ \t]+$/, "")
  if ($0 != "" && substr($0, 1, 1) != "#") { n++; pat[n] = tolower($0); src[n] = FNR }
  next
}

function check(text, where,   t, i) {
  t = tolower(text)
  for (i = 1; i <= n; i++) {
    if (index(t, pat[i])) {
      print "  " where " (denylist line " src[i] ")"
      found = 1
    }
  }
}

# The text with every denylisted string replaced by ***.
function mask(text,   i, p, out, rest) {
  for (i = 1; i <= n; i++) {
    out = ""
    rest = text
    while ((p = index(tolower(rest), pat[i])) > 0) {
      out = out substr(rest, 1, p - 1) "***"
      rest = substr(rest, p + length(pat[i]))
    }
    text = out rest
  }
  return text
}

mode == "msg" {
  if (substr($0, 1, length(cc)) == cc && $0 ~ / -+ >8 -+\r?$/) { done = 1 }
  if (done || substr($0, 1, length(cc)) == cc) next
  check($0, "commit message line " FNR)
  next
}

/^diff --git / { header = 1; file = ""; next }
header && /^\+\+\+ / {
  file = substr($0, 5)
  sub(/\t$/, "", file)
  if (file == "/dev/null") file = ""
  else check(file, "file name " mask(file))
  next
}
/^@@ / {
  header = 0
  s = $0
  sub(/^@@ -[0-9,]+ \+/, "", s)
  sub(/[ ,].*$/, "", s)
  line = s + 0
  next
}
header { next }
/^\+/ { if (file != "") check(substr($0, 2), mask(file) ":" line); line++; next }
/^ / { line++ }

END { exit found ? 1 : 0 }
