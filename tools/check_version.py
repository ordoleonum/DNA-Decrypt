"""Checks that the version number is kept in one place.

VERSION holds the only copy. app/app.js and launcher/Launcher.cs must not hard-code it (build_exe.ps1 fills it in),
README.md's Status section must name it, and when run for a release tag (GITHUB_REF=refs/tags/vX.Y.Z) the tag must
match it. Usage: python tools/check_version.py
"""
import os
import re
import sys

root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def read(rel):
    with open(os.path.join(root, rel), encoding='utf-8') as f:
        return f.read()


errors = []
version = read('VERSION').strip()
if not re.fullmatch(r'\d+\.\d+\.\d+', version):
    errors.append("VERSION must look like 1.2.3 (found %r)" % version)
if re.search(r"version:\s*'v?\d+\.\d+\.\d+'", read('app/app.js')):
    errors.append('app/app.js hard-codes the version; it is read from the page, which build_exe.ps1 fills in from VERSION')
if re.search(r'Assembly(File)?Version\(', read('launcher/Launcher.cs')):
    errors.append('launcher/Launcher.cs sets AssemblyVersion; build_exe.ps1 generates it from VERSION')
for k in ('{{VERSION}}', '{{BUILD_DATE}}'):
    if k not in read('app/page.html'):
        errors.append('app/page.html is missing the %s placeholder' % k)
if ('Version %s ' % version) not in read('README.md'):
    errors.append("README.md's Status section does not say 'Version %s'" % version)
ref = os.environ.get('GITHUB_REF', '')
if ref.startswith('refs/tags/') and ref != 'refs/tags/v' + version:
    errors.append('release tag %s does not match VERSION (expected v%s)' % (ref[len('refs/tags/'):], version))

for e in errors:
    print('ERROR: ' + e)
if errors:
    sys.exit(1)
print('Version %s is consistent.' % version)
