# Run the actual workflow guard and release steps without a runner or Apple account.
require "fileutils"
require "open3"
require "tmpdir"
require "yaml"

root = File.expand_path("../..", __dir__)
job = YAML.load_file("#{root}/.github/workflows/ios-testflight.yml").fetch("jobs").fetch("testflight")
abort "release environment changed" unless job["environment"] == "ios-release"
steps = job.fetch("steps")
guard = steps.first
names = %w[
  APPLE_TEAM_ID SMITHERS_IOS_PROVISIONING_PROFILE_NAME
  SMITHERS_IOS_SHARE_EXTENSION_PROVISIONING_PROFILE_NAME
  APP_STORE_CONNECT_KEY_ID APP_STORE_CONNECT_ISSUER_ID APP_STORE_CONNECT_API_KEY_P8
  IOS_SIGNING_P12_BASE64 IOS_SIGNING_P12_PASSWORD IOS_PROVISIONING_PROFILE_BASE64
  IOS_SHARE_EXTENSION_PROVISIONING_PROFILE_BASE64
]
used = steps.drop(1).flat_map { |s| s.fetch("env", {}).values }.flat_map { |v| v.scan(/secrets\.(\w+)/).flatten }
abort "guard and downstream secret names differ" unless used.uniq.sort == names.sort
inputs = names.to_h { |name| [name, "synthetic   value\n"] }
names.each do |name|
  abort "incorrect mapping for #{name}" unless guard.dig("env", name) == "${{ secrets.#{name} }}"
end

def run_step(step, env)
  Open3.capture2e(env, "/bin/bash", "-eo", "pipefail", "-c", step.fetch("run"), unsetenv_others: true)
end

output, status = run_step(guard, inputs)
abort "configured guard should pass silently" unless status.success? && output.empty?
[nil, "", " \t\n"].each do |invalid|
  names.each do |name|
    output, status = run_step(guard, inputs.merge(name => invalid))
    abort "expected only #{name} to fail" unless status.exitstatus == 1 &&
      output.lines.size == 1 && output.include?("::error::") && output.include?(name) && !output.include?("synthetic")
  end
end
output, status = run_step(guard, {})
abort "must report every missing input" unless status.exitstatus == 1 &&
  output.lines.size == names.size && names.all? { |name| output.include?(name) }
puts "TestFlight input checks passed for all #{names.size} inputs"

archive_index = steps.index { |step| step["id"] == "archive" }
archive, upload = steps.fetch(archive_index), steps.fetch(archive_index + 1)
abort "archive and upload must both be required" if [archive, upload].any? { |s| s["if"] || s["continue-on-error"] }
abort "archive must not receive upload credentials" if archive["env"].keys.any? { |k| k.start_with?("APP_STORE_CONNECT") }

Dir.mktmpdir do |dir|
  Dir.chdir(dir) do
    # No system Xcode or xcrun on PATH, even when running locally on a Mac.
    FileUtils.mkdir_p(%w[bin ios/scripts ghostty/zig-out/lib/ghostty-vt.xcframework
                         libsmithers/zig-out/lib/libsmithers-ios.xcframework])
    %w[bash cat dirname env mkdir rm].each do |name|
      executable = ["/bin/#{name}", "/usr/bin/#{name}"].find { |p| File.executable?(p) }
      File.symlink(executable, "bin/#{name}")
    end
    FileUtils.cp(Dir["#{root}/ios/scripts/*testflight.sh"], "ios/scripts")
    File.write("bin/xcodegen", "#!/bin/bash\nexit 0\n")
    File.write("bin/xcodebuild", <<~'SH')
      #!/bin/bash
      if [[ "$1" == -exportArchive ]]; then
        echo ipa > "build/ios-archive/Signed App.ipa"
      elif [[ -n "$FAIL_ARCHIVE" ]]; then
        exit 65
      fi
    SH
    File.write("bin/xcrun", <<~'SH')
      #!/bin/bash
      echo called >> uploads
      [[ "$1" == altool && "$2" == --upload-app && "$6" == "build/ios-archive/Signed App.ipa" ]] || exit 1
      [[ -s "$HOME/.appstoreconnect/private_keys/AuthKey_fake.p8" ]] || exit 1
      exit "${FAIL_UPLOAD:-0}"
    SH
    FileUtils.chmod(0755, %w[bin/xcodegen bin/xcodebuild bin/xcrun])
    base = { "PATH" => "#{dir}/bin", "HOME" => dir }
    signing = base.merge(archive.fetch("env").transform_values { |v| v.start_with?("$") ? "fake" : v })
    publishing = base.merge(upload.fetch("env").transform_values { "fake" })

    _, status = run_step(archive, signing.merge("FAIL_ARCHIVE" => "1"))
    abort "archive failure must propagate" unless status.exitstatus == 2
    _, status = run_step(upload, publishing)
    abort "missing IPA must fail before upload" unless status.exitstatus == 1 && !File.exist?("uploads")
    output, status = run_step(archive, signing)
    abort "archive failed or attempted upload: #{output}" unless status.success? && !File.exist?("uploads")
    [1, 0].each do |failure|
      output, status = run_step(upload, publishing.merge("FAIL_UPLOAD" => failure.to_s))
      abort "unexpected upload result: #{output}" unless status.exitstatus == (failure == 1 ? 4 : 0)
      abort "upload key left on disk" unless Dir[".appstoreconnect/private_keys/*"].empty?
    end
    local_key = ".appstoreconnect/private_keys/AuthKey_fake.p8"
    File.write(local_key, "fake\n")
    output, status = run_step(archive, signing.merge(publishing).merge("SKIP_UPLOAD" => nil))
    abort "local build and upload failed: #{output}" unless status.success? && File.read(local_key) == "fake\n"
    File.write(local_key, "different")
    _, status = run_step(upload, publishing)
    abort "must preserve a different existing key" unless status.exitstatus == 1 && File.read(local_key) == "different"
    File.write("build/ios-archive/extra.ipa", "extra")
    _, status = run_step(upload, publishing)
    abort "ambiguous IPA must fail without upload" unless status.exitstatus == 1 && File.readlines("uploads").size == 3
  end
end
puts "Offline archive and TestFlight upload checks passed"
