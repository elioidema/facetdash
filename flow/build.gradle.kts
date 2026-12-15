import com.github.jengelman.gradle.plugins.shadow.tasks.ShadowJar

plugins {
    kotlin("jvm")
    id("com.gradleup.shadow")
    jacoco
}

kotlin {
    jvmToolchain(21)
}

dependencies {
    implementation("de.siegmar:fastcsv:3.6.0")
    implementation("com.fasterxml.jackson.module:jackson-module-kotlin:2.18.3")
    implementation("com.fasterxml.jackson.dataformat:jackson-dataformat-yaml:2.18.3")
    implementation("com.networknt:json-schema-validator:1.5.6")
    runtimeOnly("org.slf4j:slf4j-nop:2.0.16")

    testImplementation(kotlin("test"))
    testImplementation("org.junit.jupiter:junit-jupiter:5.11.4")
    testImplementation("com.h2database:h2:2.3.232")
}

tasks.processResources {
    // Reuse sample-projects/ YAML files directly as classpath templates (single source of truth)
    from("../sample-projects/demo_retail/flow/flow.yaml") { into("templates/retail/flow") }
    from("../sample-projects/demo_retail/dashboards/sales_explorer.yaml") { into("templates/retail/dashboards/en") }

    from("../sample-projects/demo_helpdesk/flow/flow.yaml") { into("templates/helpdesk/flow") }
    from("../sample-projects/demo_helpdesk/dashboards/support_overzicht.yaml") {
        into("templates/helpdesk/dashboards/nl")
        rename { "helpdesk_explorer.yaml" }
    }

    from("../sample-projects/demo_website/flow/flow.yaml") { into("templates/website/flow") }
    from("../sample-projects/demo_website/dashboards/traffic_overview.yaml") {
        into("templates/website/dashboards/en")
        rename { "website_traffic.yaml" }
    }

    from("../sample-projects/demo_finance/flow") {
        include("*.yaml")
        into("templates/finance/flow")
    }
    from("../sample-projects/demo_finance/dashboards/actuals_vs_budget.yaml") { into("templates/finance/dashboards/en") }

    from("../sample-projects/demo_jdbc_store/flow/flow.yaml") { into("templates/jdbc/flow") }
    from("../sample-projects/demo_jdbc_store/flow/sources/StoreDb.java") { into("templates/jdbc/flow/sources") }
    from("../sample-projects/demo_jdbc_store/dashboards/music_store.yaml") { into("templates/jdbc/dashboards/en") }

    from("../sample-projects/demo_wikimedia_live/flow/flow.yaml") { into("templates/wikimedia/flow") }
    from("../sample-projects/demo_wikimedia_live/flow/sources/StreamWikimedia.java") { into("templates/wikimedia/flow/sources") }
    from("../sample-projects/demo_wikimedia_live/flow/sources/fetch_stream.sh") { into("templates/wikimedia/flow/sources") }
    from("../sample-projects/demo_wikimedia_live/dashboards/live_edits.yaml") { into("templates/wikimedia/dashboards/en") }

    // Bundle canonical Draft-07 JSON Schemas from ui/schemas/ (single source of truth for CLI & browser)
    from("../ui/schemas") {
        include("*.schema.json")
        into("schemas")
    }
}

tasks.test {
    useJUnitPlatform()
    finalizedBy(tasks.jacocoTestReport)
}

tasks.jacocoTestReport {
    dependsOn(tasks.test)
    // Exclude synthetic demo data generators so JaCoCo reflects true core ingestion engine coverage
    classDirectories.setFrom(
        files(classDirectories.files.map {
            fileTree(it) {
                exclude("com/facetdash/flow/demo/**")
            }
        })
    )
    reports {
        xml.required.set(true)
        html.required.set(true)
    }
}

tasks.withType<ShadowJar> {
    archiveBaseName.set("facetdash-flow")
    archiveClassifier.set("")
    archiveVersion.set("")
    mergeServiceFiles()
    manifest {
        attributes["Main-Class"] = "com.facetdash.flow.MainKt"
    }
}
