#!/usr/bin/env perl
# Patch a copied Claude extension so its side panel works in Vivaldi.
#
# Usage: vivaldi-patch.pl <extension-dir>
#
# Called by install.sh after it copies the extension and patches manifest.json.
# Vivaldi hosts side panels inside a tab and ignores chrome.sidePanel.setOptions(),
# which breaks several assumptions in the extension's code. Each patch below names
# the assumption it removes. The patches match the minified code by pattern, so
# minified identifiers may change between builds; a required patch that matches
# nothing stops the install instead of producing a half-patched copy.
#
# Checked against extension 1.0.125. The older patterns (<= 1.0.106) are kept from
# install.ps1 and the upstream pull requests.

use strict;
use warnings;
use File::Basename qw(dirname);
use File::Copy qw(copy);

my $dir = shift or die "usage: $0 <extension-dir>\n";
my $here = dirname(__FILE__);

sub ok   { print "\e[32m    $_[0]\e[0m\n" }
sub warn_ { print "\e[33m    $_[0]\e[0m\n" }
sub fail { print "\e[31m    $_[0]\e[0m\n"; exit 1 }

sub slurp {
    my ($path) = @_;
    open my $fh, '<:raw', $path or fail("Cannot read $path: $!");
    local $/;
    return scalar <$fh>;
}

sub spew {
    my ($path, $content) = @_;
    open my $fh, '>:raw', $path or fail("Cannot write $path: $!");
    print {$fh} $content;
    close $fh or fail("Cannot write $path: $!");
}

# --- Load every JS asset once; write back only the ones that change ---------
opendir my $dh, "$dir/assets" or fail("No assets/ folder in $dir");
my @names = sort grep { /\.js\z/ } readdir $dh;
closedir $dh;
my %js      = map { $_ => slurp("$dir/assets/$_") } @names;
my %changed;

# Minified identifiers can contain $.
my $id = qr/[\w\$]+/;

# Apply one substitution to every JS asset; return how many places it changed.
sub patch_all {
    my ($re, $replace) = @_;
    my $total = 0;
    for my $name (@names) {
        my $n = ($js{$name} =~ s/$re/$replace->()/ge);
        if ($n) { $total += $n; $changed{$name} = 1 }
    }
    return $total;
}

# A sender that is the side panel, or claude.ai framed in it. In Chrome its
# sender.tab is undefined. In Vivaldi it is the tab hosting the panel.
sub in_panel {
    my ($s) = @_;
    return qq{(void 0===$s.tab||($s.tab.url||"").startsWith(chrome.runtime.getURL("sidepanel.html")))};
}

# --- 1. Panel query string ----------------------------------------------------
# The panel reads tabId (and mode, requestId, ...) from location.search. The loader
# can't put tabId in the URL without Vivaldi resetting the panel, so it passes the
# query through globalThis.__vivaldiSearch. Where that is unset (every page but
# the panel), the code reads location.search as before.
my $n = patch_all(qr/new URLSearchParams\((?:window\.)?location\.search\)/,
    sub { 'new URLSearchParams(globalThis.__vivaldiSearch??location.search)' });
$n or fail("No location.search reads found; extension layout changed.");
ok("Panel reads its tabId from the loader ($n places)");

# --- 2. Sender checks: "is this an extension page?" ---------------------------
# The service worker trusts a sender only when sender.tab is undefined. True for
# Chrome's side panel, false in Vivaldi, so every panel request fails with "sender
# is not an extension page". The sender URL check stays, so content scripts and
# web pages are still rejected.
# 1.0.107+: a shared helper already checks the id and the extension URL; drop
# only its `tab === undefined` clause.
$n = patch_all(
    qr/void 0===($id)\.tab&&(\1\.id===chrome\.runtime\.id&&"string"==typeof \1\.url&&\1\.url\.startsWith\(`chrome-extension:\/\/\$\{chrome\.runtime\.id\}\/`\))/,
    sub { $2 });
# <= 1.0.106: the check is inline in the service worker; check the URL instead.
$n += patch_all(qr/return void 0===($id)\.tab&&\1\.id===chrome\.runtime\.id\}/,
    sub { "return $1.id===chrome.runtime.id&&($1.url||\"\").startsWith(chrome.runtime.getURL(\"\"))}" });
$n or fail("Sender check not found; extension layout changed.");
ok("Side panel accepted as an extension page");

# --- 3. Sender checks: "which tab is this panel for?" -------------------------
# 1.0.107+: the service worker reads the panel's tabId from the sender URL, which
# never has one in Vivaldi ("panelTabId does not match the sending document").
# Fall back to the panelTabId the panel sends. The sender is already known to be
# an extension page (patch 2).
$n = patch_all(
    qr/const ($id)=($id)\(($id)\.url\),($id)=($id)\.panelTabId;if\(void 0===\1\|\|/,
    sub { "const $4=$5.panelTabId,$1=$2($3.url)??(Number.isInteger($4)?$4:void 0);if(void 0===$1||" });
$n ? ok("Panel tabId taken from the panel when its URL has none")
   : warn_("panelTabId check not found (older build?); skipped.");

# --- 4. Sender checks: claude.ai framed in the panel --------------------------
# claude.ai inside the panel messages the service worker (onMessageExternal). Its
# sender.tab is the panel's host tab, so trust it when that tab is sidepanel.html.
# A claude.ai page in a normal tab is still treated as a tab.
my $external = patch_all(
    qr/("get_sidepanel_host_info"===$id\.type\)try\{const $id=)void 0===($id)\.tab/,
    sub { $1 . in_panel($2) });
$external += patch_all(
    qr/($id\.includes\($id\.type\)\)\{if\()void 0!==($id)\.tab(\|\|!$id\(\2\.origin\))/,
    sub { $1 . '!' . in_panel($2) . $3 });
$external == 2 ? ok("claude.ai in the panel accepted as the panel")
               : warn_("Only $external/2 claude.ai sender checks patched; extension layout changed.");

# --- 5. Sender checks: panel zoom keys ---------------------------------------
$n = patch_all(
    qr/("panel_zoom_key"===$id\?\.type&&\[[^\]]*\]\.includes\($id\.step\)&&)void 0===($id)\.tab/,
    sub { "$1(void 0===$2.tab||($2.url||\"\").startsWith(chrome.runtime.getURL(\"sidepanel.html\")))" });
$n ? ok("Panel zoom keys accepted")
   : warn_("Panel zoom key check not found; Cmd/Ctrl +/- may not zoom the panel.");

# --- 6. Panel window check ----------------------------------------------------
# 1.0.107+: the panel calls chrome.tabs.getCurrent(), which is undefined for
# Chrome's side panel. In Vivaldi it returns the host tab, and getContexts() never
# reports SIDE_PANEL, so the panel refuses itself and shows "Claude isn't available
# on this page". Keep the framed and window-handover checks; accept the rest as
# the side panel.
$n = patch_all(
    qr/($id)=$id\?"no_handover":"unlisted_not_side_panel"\}\}\}catch\(($id)\)\{\1="check_failed"\}return\{kind:"refused",reason:\1\}\}/,
    sub { "return{kind:\"sidePanel\"}}}}catch($2){$1=\"check_failed\"}return{kind:\"refused\",reason:$1}}" });
$n ? ok("Panel accepts being hosted in a Vivaldi tab")
   : warn_("Panel window check not found (older build?); skipped.");

# --- 7. Clearer tab-group error -----------------------------------------------
# Report why the anchor tab group failed instead of a generic message.
patch_all(
    qr/catch\(($id)\)\{return\{ok:!1,error:"anchor tab-group initialization failed"\}\}/,
    sub { "catch($1){return{ok:!1,error:\"anchor tab-group initialization failed: \"+($1&&$1.message||$1)}}" });

spew("$dir/assets/$_", $js{$_}) for sort keys %changed;

# --- 8. Loader and tab-group shim ---------------------------------------------
for my $file (qw(vivaldi-tabid.js vivaldi-groups-shim.js)) {
    copy("$here/$file", "$dir/$file") or fail("Cannot copy $file: $!");
}

# The service worker loads the shim first.
my $sw_loader = "$dir/service-worker-loader.js";
spew($sw_loader, "import './vivaldi-groups-shim.js';\n" . slurp($sw_loader));

# sidepanel.html starts the loader instead of the main module.
my $html_path = "$dir/sidepanel.html";
my $html = slurp($html_path);
$html =~ s{<script type="module" crossorigin src="(/assets/sidepanel-[^"]+\.js)"></script>}
          {<script src="/vivaldi-groups-shim.js"></script><script src="/vivaldi-tabid.js" data-module="$1"></script>}
    or fail("Side panel module tag not found in sidepanel.html; extension layout changed.");
spew($html_path, $html);

# Other extension pages share the tab-group code, so they get the shim too.
opendir $dh, $dir or fail("Cannot read $dir: $!");
my $pages = 0;
for my $page (sort grep { /\.html\z/ && $_ ne 'sidepanel.html' } readdir $dh) {
    my $content = slurp("$dir/$page");
    next unless $content =~ s{(<script type="module")}{<script src="/vivaldi-groups-shim.js"></script>$1};
    spew("$dir/$page", $content);
    $pages++;
}
closedir $dh;
ok("Loader and tab-group shim added (side panel, service worker, $pages other pages)");
