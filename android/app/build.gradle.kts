import groovy.json.JsonSlurper
import java.util.Properties
import javax.inject.Inject

plugins { alias(libs.plugins.android.application) }

val project0 = rootDir.parentFile // the Aerogram folder: interface, engine, build tool
// Read through `providers`, so that Gradle notices a new version number and does not reuse its remembered settings.
val appVersion = (JsonSlurper().parseText(providers.fileContents(layout.projectDirectory.file("../../package.json")).asText.get()) as Map<*, *>)["version"] as String
/** 1.4.2 -> 1004002. `-PversionCode=…` overrides it when Google Play has already seen a number. */
val code = (findProperty("versionCode") as String?)?.toInt() ?: appVersion.substringBefore('-').split('.').map { it.toInt() }.let { (a, b, c) -> a * 1_000_000 + b * 1_000 + c }

/** The key that signs releases: environment variables first, else android/signing.properties, which git ignores. */
val signing = Properties().apply { rootDir.resolve("signing.properties").takeIf { it.exists() }?.inputStream()?.use { load(it) } }
fun sign(name: String): String? = providers.environmentVariable("AEROGRAM_$name").orNull ?: signing.getProperty(name.lowercase())

/** `-Pplay`: the copy for Google Play. It cannot install new versions of itself, because Play does that and forbids the permission for it. */
val play = providers.gradleProperty("play").isPresent

android {
    namespace = "app.aerogram.mail"
    compileSdk = 37
    defaultConfig {
        applicationId = "app.aerogram.mail"
        minSdk = 29 // Android 10: the oldest Android whose WebView still gets security updates, see docs/ANDROID-BUILD.md
        targetSdk = 36 // what Google Play asks of new apps since 31 August 2026
        versionCode = code
        versionName = appVersion
        buildConfigField("boolean", "PLAY", "$play")
        ndk { abiFilters += listOf("arm64-v8a", "armeabi-v7a", "x86_64") } // only SQLite brings native code
    }
    androidResources { localeFilters += "en" }
    buildFeatures { buildConfig = true }
    if (play) sourceSets["release"].manifest.srcFile("src/play/AndroidManifest.xml")
    signingConfigs {
        sign("KEYSTORE")?.let { store ->
            create("release") {
                storeFile = file(store); storePassword = sign("KEYSTORE_PASSWORD")
                keyAlias = sign("KEY_ALIAS"); keyPassword = sign("KEY_PASSWORD") ?: sign("KEYSTORE_PASSWORD")
            }
        }
    }
    buildTypes {
        release {
            val trial = providers.gradleProperty("trial").isPresent // the whole program, not shrunk: what goes wrong on a phone can be read
            isMinifyEnabled = !trial
            isShrinkResources = !trial
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "rules.pro")
            signingConfig = signingConfigs.findByName("release")
        }
    }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
    packaging { resources.excludes += listOf("META-INF/*.version", "META-INF/**/LICENSE*", "kotlin/**", "DebugProbesKt.bin", "kotlin-tooling-metadata.json") }
    testOptions { unitTests { isIncludeAndroidResources = true; all { it.maxHeapSize = "1g"; it.maxParallelForks = 1; it.systemProperty("aerogram.root", project0.path); it.systemProperty("aerogram.testServer", (project.findProperty("testServer") as String?).orEmpty()); it.testLogging { events("failed"); exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.SHORT } } } }
    lint { warningsAsErrors = false; abortOnError = true; checkReleaseBuilds = false }
}
kotlin { compilerOptions { jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17; allWarningsAsErrors = false } }

dependencies {
    implementation(libs.core)
    implementation(libs.activity)
    implementation(libs.webkit)
    implementation(libs.browser)
    implementation(libs.work)
    implementation(libs.sqlite)
    implementation(libs.splash)
    implementation(libs.play.auth)
    implementation(libs.okhttp)
    implementation(libs.coroutines)
    testImplementation(libs.junit)
    testImplementation(libs.robolectric)
    testImplementation(libs.test.core)
    testImplementation(libs.okhttp.tls)
    testImplementation(libs.mockwebserver)
    testImplementation(libs.work.testing)
    testRuntimeOnly(libs.sqlite.jvm) // the same SQLite for this computer
}

/** `-PstandIn` packs src/standin instead of the engine: a page that tries every part of the bridge on a real phone. Interface and engine: `node tools/build.mjs android` writes build/android, this packs it into the app. */
abstract class PackWeb @Inject constructor(private val run: ExecOperations, private val files: FileSystemOperations) : DefaultTask() {
    @get:InputFiles @get:PathSensitive(PathSensitivity.RELATIVE) abstract val sources: ConfigurableFileCollection
    @get:InputDirectory @get:PathSensitive(PathSensitivity.RELATIVE) abstract val standIn: DirectoryProperty
    @get:Input abstract val mayStandIn: Property<Boolean>
    @get:Input abstract val wantStandIn: Property<Boolean>
    @get:Internal abstract val root: DirectoryProperty
    @get:OutputDirectory abstract val out: DirectoryProperty
    @TaskAction fun pack() {
        val home = root.get().asFile
        run.exec { workingDir = home; commandLine("node", "tools/build.mjs", "android") }
        val made = home.resolve("build/android")
        val whole = made.resolve("engine/engine.html").exists() && !wantStandIn.get()
        if (!whole && !mayStandIn.get()) throw GradleException("build/android/engine is missing: a release needs the real mail engine")
        if (!whole) logger.warn("Packing the small stand-in page instead of the mail engine")
        files.sync { from(made) { if (!whole) exclude("engine/**") }; if (!whole) from(standIn) { into("engine") }; into(out) }
    }
}
androidComponents {
    onVariants { variant ->
        val pack = tasks.register<PackWeb>("pack${variant.name.replaceFirstChar(Char::uppercase)}Web") {
            root = project0
            sources.from(files("$project0/index.html", "$project0/package.json", "$project0/package-lock.json", "$project0/tools/build.mjs", "$project0/config"), fileTree("$project0/js"), fileTree("$project0/css"), fileTree("$project0/vendor"), fileTree("$project0/engine/src"), fileTree("$project0/engine/host"))
            standIn = layout.projectDirectory.dir("src/standin")
            mayStandIn = variant.buildType == "debug" // a release never leaves without the real engine
            wantStandIn = variant.buildType == "debug" && providers.gradleProperty("standIn").isPresent
        }
        variant.sources.assets?.addGeneratedSourceDirectory(pack, PackWeb::out)
    }
}

/** `-PtestCa=/path/ca.pem`: a debug build that also trusts the certificate of tools/testserver, reached from the emulator at 10.0.2.2. */
abstract class TestCa : DefaultTask() {
    @get:InputFile @get:PathSensitive(PathSensitivity.NONE) abstract val ca: RegularFileProperty
    @get:OutputDirectory abstract val out: DirectoryProperty
    @TaskAction fun write() {
        val res = out.get().asFile
        res.resolve("raw").mkdirs(); res.resolve("xml").mkdirs()
        ca.get().asFile.copyTo(res.resolve("raw/test_ca.pem"), overwrite = true)
        res.resolve("xml/network.xml").writeText("""<?xml version="1.0" encoding="utf-8"?>
<network-security-config><base-config cleartextTrafficPermitted="false"><trust-anchors><certificates src="system" /><certificates src="@raw/test_ca" /></trust-anchors></base-config></network-security-config>
""")
    }
}
providers.gradleProperty("testCa").orNull?.let { path ->
    androidComponents.onVariants(androidComponents.selector().withBuildType("debug")) { variant ->
        val task = tasks.register<TestCa>("testCaResources") { ca = file(path) }
        variant.sources.res?.addGeneratedSourceDirectory(task, TestCa::out)
    }
}
