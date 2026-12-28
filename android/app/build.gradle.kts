plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.kapt")
}

android {
    namespace = "com.habitline"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.habitline"
        minSdk = 26
        targetSdk = 34
        versionCode = 11
        versionName = "1.9-smart-habits"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
        create("preview2") {
            initWith(getByName("release"))
            applicationIdSuffix = ".preview2"
            versionNameSuffix = "-preview2"
            matchingFallbacks += "release"
            signingConfig = null
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }

    kotlinOptions {
        jvmTarget = "1.8"
    }

    packaging {
        resources {
            excludes += "META-INF/versions/9/OSGI-INF/MANIFEST.MF"
            pickFirsts += "META-INF/LICENSE.md"
        }
    }

    buildFeatures {
        viewBinding = true
    }
    sourceSets.getByName("test").resources.srcDir("../../shared/fixtures")
    sourceSets.getByName("androidTest").assets.srcDir("schemas")
}

// Hosted CI passes unsigned intermediates to the protected signing job.
// Locally the signer reads .env itself so Gradle never handles the passwords.
val hostedCandidate = providers.environmentVariable("GITHUB_ACTIONS").orNull == "true" &&
    providers.gradleProperty("unsignedCandidate").orNull == "true"
for ((variant, target) in mapOf("release" to "production", "preview2" to "preview2")) {
    val version = android.defaultConfig.versionName!! + if (variant == "preview2") "-preview2" else ""
    val code = android.defaultConfig.versionCode!!
    val sdk = androidComponents.sdkComponents.sdkDirectory
    tasks.matching { it.name == "assemble" + variant.replaceFirstChar { c -> c.uppercase() } }.configureEach {
        if (!hostedCandidate) {
            outputs.upToDateWhen { false }
            doLast {
                project.exec {
                    commandLine(if (System.getProperty("os.name").startsWith("Windows")) "python" else "python3",
                        "-B", rootProject.file("ci/local_sign.py"), target,
                        layout.buildDirectory.file("outputs/apk/$variant/app-$variant-unsigned.apk").get().asFile,
                        sdk.get().dir("build-tools/34.0.0").asFile, code, version)
                }
            }
        }
    }
}

kapt {
    arguments { arg("room.schemaLocation", file("schemas").absolutePath) }
}

dependencies {
    implementation("androidx.work:work-runtime-ktx:2.9.1")
    implementation("androidx.room:room-runtime:2.6.1")
    implementation("androidx.room:room-ktx:2.6.1")
    kapt("androidx.room:room-compiler:2.6.1")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.7.0")
    implementation("androidx.lifecycle:lifecycle-viewmodel-ktx:2.7.0")
    implementation("androidx.lifecycle:lifecycle-viewmodel-savedstate:2.7.0")
    androidTestImplementation("androidx.test:runner:1.5.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.5")
    testImplementation("junit:junit:4.13.2")
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.constraintlayout:constraintlayout:2.1.4")
    implementation("androidx.recyclerview:recyclerview:1.3.2")
    implementation("com.google.code.gson:gson:2.11.0")
    implementation("org.bouncycastle:bcpkix-jdk18on:1.87")
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")
    implementation("com.google.zxing:core:3.5.4")
}
