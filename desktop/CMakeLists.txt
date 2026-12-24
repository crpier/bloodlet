cmake_minimum_required(VERSION 3.21)
project(bloodlet VERSION 0.1.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_AUTOMOC ON)
set(CMAKE_AUTORCC ON)
if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE Release)
endif()

find_package(Qt6 REQUIRED COMPONENTS Core Gui Network Qml Quick QuickControls2 DBus Test)
find_package(PkgConfig REQUIRED)
pkg_check_modules(AUDIO REQUIRED IMPORTED_TARGET libpipewire-0.3 opus libmpg123 libsoup-3.0)
find_program(BLOOD blood HINTS "$ENV{HOME}/.blood/bin" REQUIRED)
set(BLOODLET_SOURCE "${CMAKE_CURRENT_SOURCE_DIR}/../server" CACHE PATH "Bloodlet station sources")
if(NOT EXISTS "${BLOODLET_SOURCE}/receiver.blood")
  message(FATAL_ERROR "Set -DBLOODLET_SOURCE=/path/to/bloodlet/server to the Bloodlet server source tree")
endif()
# Compile the same receiver as the web player, without importing the publisher
# or writing generated files into the server's working tree.
set(core "${CMAKE_CURRENT_BINARY_DIR}/core")
foreach(part clock listener receiver visuals player)
  configure_file("${BLOODLET_SOURCE}/${part}.blood" "${core}/${part}.blood" COPYONLY)
endforeach()
configure_file("../brp/ring.blood" "${core}/ring.blood" COPYONLY)
configure_file("../brp/package.blood.in" "${core}/package.blood" COPYONLY)
file(GLOB inputs "${core}/*.blood")
add_custom_command(OUTPUT "${core}/radio.a" "${core}/radio.h"
  COMMAND "${BLOOD}" build bloodlet --release --emit staticlib --emit-header radio.h -o radio.a
  WORKING_DIRECTORY "${core}" DEPENDS ${inputs} VERBATIM)
add_custom_target(radio DEPENDS "${core}/radio.a" "${core}/radio.h")

# Everything but main.cpp, shared by the app and the tests, so each source
# compiles once and a new file in src/ needs no line here.
file(GLOB bloodlet_sources CONFIGURE_DEPENDS src/*.cpp src/*.h)
list(REMOVE_ITEM bloodlet_sources ${CMAKE_SOURCE_DIR}/src/main.cpp)
add_library(bloodlet_core STATIC ${bloodlet_sources})
add_dependencies(bloodlet_core radio)
target_include_directories(bloodlet_core PUBLIC src "${core}")
target_link_libraries(bloodlet_core PUBLIC
  "${core}/radio.a" PkgConfig::AUDIO
  Qt6::Core Qt6::Gui Qt6::Network Qt6::Qml Qt6::Quick Qt6::QuickControls2 Qt6::DBus)
target_compile_options(bloodlet_core PUBLIC -Wall -Wextra)

add_executable(bloodlet src/main.cpp src/resources.qrc)
target_link_libraries(bloodlet PRIVATE bloodlet_core)

# The tests load the real Main.qml, so they carry the resources too.
enable_testing()
add_test(NAME blood_core COMMAND "${BLOOD}" test --release WORKING_DIRECTORY "${core}")
add_executable(bloodlet_tests tests/bloodlet_tests.cpp src/resources.qrc)
target_link_libraries(bloodlet_tests PRIVATE bloodlet_core Qt6::Test)
add_test(NAME bloodlet_tests COMMAND bloodlet_tests)
set_tests_properties(bloodlet_tests PROPERTIES ENVIRONMENT QT_QPA_PLATFORM=offscreen)
add_executable(playback tests/playback.cpp src/resources.qrc)
target_link_libraries(playback PRIVATE bloodlet_core Qt6::Test)
option(TEST_STAGING "Exercise private silent Cloudflare station and PipeWire" OFF)
if(TEST_STAGING)
  add_test(NAME playback COMMAND dbus-run-session -- $<TARGET_FILE:playback>)
  set_tests_properties(playback PROPERTIES ENVIRONMENT "QT_QPA_PLATFORM=offscreen;QT_QUICK_BACKEND=software")
endif()

# `cmake --install build --prefix ~/.local` puts the app in the launcher
# before it is packaged; a package installs the same files under /usr.
include(GNUInstallDirs)
install(TARGETS bloodlet RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR})
install(FILES share/bloodlet.desktop DESTINATION ${CMAKE_INSTALL_DATADIR}/applications)
install(FILES share/bloodlet.svg DESTINATION ${CMAKE_INSTALL_DATADIR}/icons/hicolor/scalable/apps)
install(FILES LICENSE DESTINATION ${CMAKE_INSTALL_DATADIR}/licenses/bloodlet)
