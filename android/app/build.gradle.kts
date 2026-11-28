plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "xyz.idlesys.adbbridge"
    compileSdk = 35

    defaultConfig {
        applicationId = "xyz.idlesys.adbbridge"
        minSdk = 26
        targetSdk = 35
        versionCode = 4
        versionName = "1.3"
    }

    // Release signing: set ADB_BRIDGE_KEYSTORE (path), ADB_BRIDGE_KEYSTORE_PASSWORD, ADB_BRIDGE_KEY_ALIAS and
    // ADB_BRIDGE_KEY_PASSWORD (env vars or -P gradle properties). Without them, release builds use the debug key.
    fun secret(name: String): String? =
        System.getenv(name)?.takeIf { it.isNotBlank() } ?: (project.findProperty(name) as String?)?.takeIf { it.isNotBlank() }
    val keystore = secret("ADB_BRIDGE_KEYSTORE")
    signingConfigs {
        if (keystore != null) {
            create("release") {
                storeFile = file(keystore)
                storePassword = secret("ADB_BRIDGE_KEYSTORE_PASSWORD")
                keyAlias = secret("ADB_BRIDGE_KEY_ALIAS")
                keyPassword = secret("ADB_BRIDGE_KEY_PASSWORD") ?: secret("ADB_BRIDGE_KEYSTORE_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName(if (keystore != null) "release" else "debug")
        }
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

dependencies {
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    testImplementation("junit:junit:4.13.2")
}
