package main

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

func TestCleanRemote(t *testing.T) {
	if p, _ := cleanRemote("/a//b/./c/"); p != "a/b/c" {
		t.Fatalf("got %q", p)
	}
	if p, _ := cleanRemote("/"); p != "" {
		t.Fatalf("got %q", p)
	}
	if _, err := cleanRemote("a/../b"); err == nil {
		t.Fatal("want an error for ..")
	}
}

func TestFindSidecar(t *testing.T) {
	has := func(names ...string) func(string) bool {
		return func(n string) bool {
			for _, x := range names {
				if x == n {
					return true
				}
			}
			return false
		}
	}
	cases := []struct{ name, have, want string }{
		{"IMG_1.jpg", "IMG_1.jpg.json", "IMG_1.jpg.json"},
		{"IMG_1.jpg", "IMG_1.jpg.supplemental-metadata.json", "IMG_1.jpg.supplemental-metadata.json"},
		{"IMG_1.jpg", "IMG_1.jpg.supplemental-metad.json", "IMG_1.jpg.supplemental-metad.json"},
		{"IMG_1-edited.jpg", "IMG_1.jpg.json", "IMG_1.jpg.json"},
		{"IMG_1(1).jpg", "IMG_1.jpg(1).json", "IMG_1.jpg(1).json"},
		{"IMG_2.jpg", "IMG_1.jpg.json", ""},
	}
	for _, c := range cases {
		if got := findSidecar(c.name, has(c.have)); got != c.want {
			t.Errorf("%s: got %q want %q", c.name, got, c.want)
		}
	}
}

func TestParseTakeout(t *testing.T) {
	m := parseTakeout([]byte(`{"photoTakenTime":{"timestamp":"1546300800"},"geoData":{"latitude":15.5,"longitude":73.8},"description":" Beach "}`))
	if m == nil || m.TakenAt != "2019-01-01T00:00:00.000Z" || *m.Lat != 15.5 || *m.Lng != 73.8 || m.Description != "Beach" {
		t.Fatalf("got %+v", m)
	}
	// geoData zero: geoDataExif is used.
	m = parseTakeout([]byte(`{"geoData":{"latitude":0,"longitude":0},"geoDataExif":{"latitude":1,"longitude":2}}`))
	if m == nil || *m.Lat != 1 || *m.Lng != 2 || m.TakenAt != "" {
		t.Fatalf("got %+v", m)
	}
	for _, bad := range []string{`{"geoData":{"latitude":0,"longitude":0}}`, `not json`, `{"geoData":{"latitude":200,"longitude":0}}`} {
		if parseTakeout([]byte(bad)) != nil {
			t.Errorf("want nil for %s", bad)
		}
	}
}

func TestMonthDir(t *testing.T) {
	if got := monthDir(time.Date(2024, 3, 5, 12, 0, 0, 0, time.Local)); got != "Camera/2024/03" {
		t.Fatal(got)
	}
	if got := monthDir(time.Date(2019, 12, 31, 12, 0, 0, 0, time.Local)); got != "Camera/2019/12" {
		t.Fatal(got)
	}
}

func TestCompanionOf(t *testing.T) {
	names := []string{"IMG_1.HEIC", "IMG_1.MOV", "IMG_1.HEIC.xmp", "IMG_2.jpg", "IMG_2.xmp", "clip.mov"}
	cases := map[string]string{"IMG_1.MOV": "IMG_1.HEIC", "IMG_1.HEIC.xmp": "IMG_1.HEIC", "IMG_2.xmp": "IMG_2.jpg", "clip.mov": "", "IMG_1.HEIC": ""}
	for name, want := range cases {
		if got := companionOf(name, names); got != want {
			t.Errorf("%s: got %q want %q", name, got, want)
		}
	}
}

func TestCollectJobs(t *testing.T) {
	root := filepath.Join(t.TempDir(), "trip")
	os.MkdirAll(filepath.Join(root, "day1"), 0o755)
	write := func(p, s string) { os.WriteFile(filepath.Join(root, p), []byte(s), 0o644) }
	write("a.txt", "a")
	write("day1/p.jpg", "p")
	write("day1/p.MOV", "m")
	write("day1/p.jpg.json", `{"photoTakenTime":{"timestamp":"1546300800"},"geoData":{"latitude":1,"longitude":2}}`)
	when := time.Date(2020, 6, 6, 12, 0, 0, 0, time.Local)
	os.Chtimes(filepath.Join(root, "a.txt"), when, when)

	remotes := func(js []*job) (out []string) {
		for _, j := range js {
			out = append(out, j.remote)
		}
		return
	}
	plain, _ := collectJobs([]string{root, filepath.Join(root, "a.txt")}, "Backup/x", false, false, false, false, nil)
	want := []string{"Backup/x/trip/a.txt", "Backup/x/trip/day1/p.MOV", "Backup/x/trip/day1/p.jpg", "Backup/x/trip/day1/p.jpg.json", "Backup/x/a.txt"}
	if !reflect.DeepEqual(remotes(plain), want) {
		t.Fatalf("got %v", remotes(plain))
	}

	tk, _ := collectJobs([]string{root}, "", true, true, true, false, nil)
	month := monthDir(time.Date(2019, 1, 1, 0, 0, 0, 0, time.UTC))
	want = []string{"Camera/2020/06/a.txt", month + "/p.MOV", month + "/p.jpg"}
	if !reflect.DeepEqual(remotes(tk), want) {
		t.Fatalf("got %v", remotes(tk))
	}
	p := tk[2]
	if p.meta == nil || p.meta.TakenAt != "2019-01-01T00:00:00.000Z" || *p.meta.Lat != 1 || p.album != "day1" {
		t.Fatalf("got %+v album %q", p.meta, p.album)
	}
}

func TestSyncDiff(t *testing.T) {
	s := func(v string) *string { return &v }
	e := func(path, kind string, sha *string, size float64) treeEntry {
		return treeEntry{ID: path, Path: path, Kind: kind, Size: size, Sha256: sha}
	}
	local := []localFile{{"same.txt", "aa", 1}, {"changed.txt", "bb", 1}, {"new.txt", "cc", 1}, {"d/keep.txt", "dd", 1}, {"nohash.txt", "ee", 5}}
	remote := []treeEntry{
		e("same.txt", "file", s("aa"), 1), e("changed.txt", "file", s("zz"), 1), e("d", "folder", nil, 0),
		e("d/keep.txt", "file", s("dd"), 1), e("d/old.txt", "file", s("11"), 1), e("gone", "folder", nil, 0),
		e("gone/a.txt", "file", s("22"), 1), e("gone/sub", "folder", nil, 0), e("extra.txt", "file", s("33"), 1),
		e("nohash.txt", "file", nil, 5),
	}
	up, trash := syncDiff(local, remote)
	if !reflect.DeepEqual(up, []string{"changed.txt", "new.txt"}) {
		t.Fatalf("upload %v", up)
	}
	var paths []string
	for _, x := range trash {
		paths = append(paths, x.Path)
	}
	if !reflect.DeepEqual(paths, []string{"d/old.txt", "extra.txt", "gone"}) {
		t.Fatalf("trash %v", paths)
	}
	// A remote folder where a local file now is: trashed, and the file uploads.
	up, trash = syncDiff([]localFile{{"x", "aa", 1}}, []treeEntry{e("x", "folder", nil, 0), e("x/y", "file", s("bb"), 1)})
	if !reflect.DeepEqual(up, []string{"x"}) || len(trash) != 1 || trash[0].Path != "x" {
		t.Fatalf("got %v %v", up, trash)
	}
}
