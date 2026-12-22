// The Android Gradle plugin brings Kotlin with it; this line only picks a newer Kotlin than its default.
buildscript { dependencies { classpath(libs.kotlin.gradle) } }
plugins { alias(libs.plugins.android.application) apply false }
