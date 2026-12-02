package com.chirper;

import com.chirper.config.EnvConfiguration;
import com.chirper.config.EnvConfiguration.DbSettings;
import com.chirper.migrate.MigrationRunner;
import java.util.Arrays;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class ChirperApplication {
  public static void main(String[] args) throws Exception {
    DbSettings db = EnvConfiguration.resolveDbSettings();
    if (Arrays.asList(args).contains("--migrate")) {
      MigrationRunner.migrateAndSeed(db);
      return;
    }

    EnvConfiguration.applySpringSystemProperties(db);
    SpringApplication.run(ChirperApplication.class, args);
  }
}
