plugins {
    id("com.android.application")
    // The Flutter Gradle Plugin must be applied after the Android and Kotlin Gradle plugins.
    id("dev.flutter.flutter-gradle-plugin")
}

android {
    namespace = "com.izhaanintellect.sotto"
    compileSdk = maxOf(flutter.compileSdkVersion, 36)
    ndkVersion = flutter.ndkVersion

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    defaultConfig {
        applicationId = "com.izhaanintellect.sotto"
        minSdk = 24
        targetSdk = 36
        // Uses the version code from pubspec.yaml. When using split APKs, 1000 * ABI_VERSION
        // is added automatically by Flutter. (https://developer.android.com/studio/build/configure-apk-splits#configure-APK-versions)
        // You can force using the value of versionCode by specifying the `-P force-version-code-ignoring-abi=true`
        // flag during build.
        versionCode = flutter.versionCode
        versionName = flutter.versionName
    }

    signingConfigs {
        create("release") {
            val keystorePath = System.getenv("ANDROID_KEYSTORE_PATH")
                ?: (project.findProperty("KEYSTORE_PATH") as? String)
                ?: (project.findProperty("KEYSTORE_FILE") as? String)
            if (keystorePath != null && file(keystorePath).exists()) {
                storeFile = file(keystorePath)
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                    ?: (project.findProperty("KEYSTORE_PASSWORD") as? String)
                    ?: ""
                keyAlias = System.getenv("ANDROID_KEY_ALIAS")
                    ?: (project.findProperty("KEY_ALIAS") as? String)
                    ?: ""
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD")
                    ?: (project.findProperty("KEY_PASSWORD") as? String)
                    ?: ""
            } else if (keystorePath != null) {
                // A release asked for its keystore: never sign it with another key.
                throw GradleException("Release keystore not found: $keystorePath")
            } else if (System.getenv("CI") == "true" &&
                gradle.startParameter.taskNames.any { it.contains("Release", ignoreCase = true) }) {
                // Only release builds need the keystore; the CI debug APK does not.
                throw GradleException("ANDROID_KEYSTORE_PATH must be set for CI release builds")
            } else {
                // Local builds without a keystore: the debug key (not for release).
                initWith(signingConfigs.getByName("debug"))
            }
        }
    }

    buildTypes {
        release {
            signingConfig = signingConfigs.getByName("release")
            ndk {
                debugSymbolLevel = "SYMBOL_TABLE"
            }
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
    }
}

flutter {
    source = "../.."
}

dependencies {
    // Notifications (incoming-call style) and the foreground service.
    implementation("androidx.core:core-ktx:1.13.1")
}
