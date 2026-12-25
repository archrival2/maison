// A split test suite with Maven (maison run --shards). (Gradle's: tests.gradle.)
//   node tests.mjs                 lists the compiled test classes that Surefire runs by default, which go by their names
//   node tests.mjs FILE a.B/c.D    writes a piece's -Dsurefire.includesFile: these in place of those names. (-Dtest=
//                                  would also change what runs of a class: its nested ones, for example.)
// "maison-class NAME" is a class (a character that a command line could change is written as ~ and four digits),
// "maison-lost WHY" something this can't name: the split is refused.
// shortcut: a parent pom outside the repository that changes Surefire's includes isn't seen; ask Maven for its
// effective pom when someone needs that. Surefire before 2.13 runs the whole suite in each piece.
import fs from "node:fs";
import path from "node:path";

const [file, only] = process.argv.slice(2);
if (file) {
  fs.writeFileSync(file, only.split("/").map((c) => `${c.replaceAll(".", "/").replace(/~[0-9a-f]{4}/g, "?")}.class\n`).join(""));
  process.exit(0);
}

const NAME = /^(Test.*|.+(Test|Tests|TestCase))$/;
const OWN = /<(includes?|excludes?|includesFile|excludesFile|test|suiteXmlFiles?|dependenciesToScan)>/;
const found = new Set();
const entries = (dir) => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};
const classes = (dir, pkg = "") => {
  for (const e of entries(dir)) {
    if (e.isDirectory()) classes(path.join(dir, e.name), `${pkg}${e.name}.`);
    else if (e.name.endsWith(".class") && !e.name.includes("$") && NAME.test(e.name.slice(0, -6))) found.add(pkg + e.name.slice(0, -6));
  }
};
const modules = (dir) => {
  for (const e of entries(dir)) {
    const f = path.join(dir, e.name);
    if (e.isDirectory() && !e.name.startsWith(".") && !["target", "src", "node_modules"].includes(e.name)) modules(f);
    if (e.name !== "pom.xml") continue;
    const pom = fs.readFileSync(f, "utf8").replace(/<!--[\s\S]*?-->/g, "");
    const surefire = pom.match(/<artifactId>\s*maven-surefire-plugin\s*<\/artifactId>[\s\S]*?<\/plugin>/g) ?? [];
    const build = pom.replace(/<(plugin|resources|testResources)>[\s\S]*?<\/\1>/g, "");
    const own = surefire.map((x) => x.match(OWN)?.[0]).find(Boolean) ?? pom.match(/<(surefire\.\w*cludes\w*|testOutputDirectory)>/)?.[0] ?? build.match(/<build>[\s\S]*?(<directory>)/)?.[1];
    if (own) console.log(`maison-lost ${f} chooses its own test classes or folders with ${own}`);
    classes(path.join(dir, "target", "test-classes"));
  }
};
modules(".");
for (const c of [...found].sort()) console.log(`maison-class ${c.replace(/[^\w.]/g, (x) => `~${x.charCodeAt(0).toString(16).padStart(4, "0")}`)}`);
